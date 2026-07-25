'use client';

import { Plus } from 'lucide-react';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { SidebarItem } from '@/components/ui/sidebar-item';
import type { Conversation, Folder, Project } from '@/lib/chat-types';

interface ConversationSidebarProps {
  projects: Project[];
  folders: Folder[];
  conversations: Conversation[];
  selectedProjectId: string;
  selectedConversationId: string | null;
  onSelectProject: (projectId: string) => void;
  onSelectConversation: (conversationId: string) => void;
  onNewConversation: () => void;
  creating?: boolean;
}

// Agrupa projetos por pasta para o <optgroup> (projetos soltos vao em "Sem
// pasta"). Mantem a ordem original dentro de cada grupo.
function groupProjects(projects: Project[], folders: Folder[]) {
  const folderName = new Map(folders.map((f) => [f.id, f.name]));
  const groups = new Map<string, Project[]>();
  for (const project of projects) {
    const key = project.folderId ? (folderName.get(project.folderId) ?? 'Sem pasta') : 'Sem pasta';
    const list = groups.get(key) ?? [];
    list.push(project);
    groups.set(key, list);
  }
  return [...groups.entries()];
}

// Navegacao do modulo IA: escolhe o projeto (escopo tenant/projeto) e a conversa,
// e cria conversa nova. CRUD de projeto/pasta e drag-and-drop ficam para depois.
export function ConversationSidebar({
  projects,
  folders,
  conversations,
  selectedProjectId,
  selectedConversationId,
  onSelectProject,
  onSelectConversation,
  onNewConversation,
  creating = false,
}: ConversationSidebarProps) {
  const grouped = React.useMemo(() => groupProjects(projects, folders), [projects, folders]);

  return (
    <div className="flex w-64 shrink-0 flex-col gap-3 border-r border-sidebar-border bg-sidebar p-3">
      <div className="grid gap-1.5">
        <label htmlFor="ia-project" className="text-xs font-medium text-muted-foreground">
          Projeto
        </label>
        <Select
          id="ia-project"
          value={selectedProjectId}
          onChange={(event) => onSelectProject(event.currentTarget.value)}
          aria-label="Projeto"
        >
          {projects.length === 0 ? (
            <option value="">Nenhum projeto</option>
          ) : (
            grouped.map(([groupName, groupProjectsList]) => (
              <optgroup key={groupName} label={groupName}>
                {groupProjectsList.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </optgroup>
            ))
          )}
        </Select>
      </div>

      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={onNewConversation}
        loading={creating}
        disabled={!selectedProjectId}
        className="justify-start"
      >
        <Plus />
        Nova conversa
      </Button>

      <nav className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto" aria-label="Conversas">
        {conversations.length === 0 ? (
          <p className="px-2 py-4 text-center text-xs text-muted-foreground">
            Nenhuma conversa ainda.
          </p>
        ) : (
          conversations.map((conversation) => (
            <SidebarItem
              key={conversation.id}
              active={conversation.id === selectedConversationId}
              onClick={() => onSelectConversation(conversation.id)}
            >
              {conversation.title ?? 'Nova conversa'}
            </SidebarItem>
          ))
        )}
      </nav>
    </div>
  );
}

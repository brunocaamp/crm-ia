import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { axe } from 'vitest-axe';

import { Tabs, TabsContent, TabsList, TabsTrigger } from './tabs';

function SampleTabs() {
  return (
    <Tabs defaultValue="overview">
      <TabsList>
        <TabsTrigger value="overview">Visao geral</TabsTrigger>
        <TabsTrigger value="activity">Atividade</TabsTrigger>
      </TabsList>
      <TabsContent value="overview">Painel de visao geral</TabsContent>
      <TabsContent value="activity">Painel de atividade</TabsContent>
    </Tabs>
  );
}

describe('Tabs', () => {
  it('renders a tablist and selects the default tab', () => {
    render(<SampleTabs />);
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Visao geral' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Painel de visao geral');
  });

  it('switches the visible panel when another tab is activated', async () => {
    const user = userEvent.setup();
    render(<SampleTabs />);
    await user.click(screen.getByRole('tab', { name: 'Atividade' }));
    expect(screen.getByRole('tab', { name: 'Atividade' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Painel de atividade');
  });

  it('has no accessibility violations', async () => {
    const { container } = render(<SampleTabs />);
    expect(await axe(container)).toHaveNoViolations();
  });
});

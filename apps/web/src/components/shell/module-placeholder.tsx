import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

export function ModulePlaceholder({ title, description }: { title: string; description: string }) {
  return (
    <Card className="mx-auto w-full max-w-xl">
      <CardHeader>
        <CardTitle className="text-xl">{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-muted-foreground">Modulo em construcao — chega em breve.</p>
      </CardContent>
    </Card>
  );
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useI18n } from '../i18n/index.js';
import { api } from '../lib/api.js';

export function SessionContextPanel({
  projectId,
  sessionId,
}: {
  projectId: string;
  sessionId: string;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const contextQuery = useQuery({
    queryKey: ['session-context', projectId, sessionId],
    queryFn: () => api.listSessionContext(projectId, sessionId),
  });

  const deleteMutation = useMutation({
    mutationFn: (itemId: string) => api.deleteSessionContextItem(projectId, sessionId, itemId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['session-context', projectId, sessionId] });
      void queryClient.invalidateQueries({ queryKey: ['session-detail', projectId, sessionId] });
    },
  });

  const items = contextQuery.data?.items ?? [];
  // Nothing to show until a task records something, so there is no loading or empty placeholder.
  if (items.length === 0 && !contextQuery.isError) return null;

  return (
    <section
      data-testid="session-context-panel"
      className="rounded-[8px] border border-border bg-card p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">
          {t('context.title')} ({items.length})
        </h3>
      </div>
      {(contextQuery.isError || deleteMutation.isError) && (
        <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <span>
            {t(contextQuery.isError ? 'context.loadFailed' : 'context.removeFailed')}{' '}
            {((contextQuery.error ?? deleteMutation.error) as Error | null)?.message}
          </span>
          {contextQuery.isError && (
            <Button type="button" variant="outline" onClick={() => void contextQuery.refetch()}>
              {t('context.retry')}
            </Button>
          )}
        </div>
      )}
      <ul className="mt-3 space-y-2">
        {items.map((item) => (
          <li
            key={item.id}
            data-testid="session-context-item"
            className="flex flex-wrap items-start justify-between gap-2 rounded-[6px] border px-3 py-2 text-xs"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-well)' }}
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge>
                  {item.kind === 'decision' ? t('context.decision') : t('context.finding')}
                </Badge>
                {item.taskExternalId && (
                  <span className="font-mono-token text-[11px] text-muted-foreground">
                    [{item.taskExternalId}]
                  </span>
                )}
                <span className="font-medium">{item.summary}</span>
              </div>
              {item.rationale && (
                <p className="text-muted-foreground">{item.rationale}</p>
              )}
              {item.files.length > 0 && (
                <p className="font-mono-token text-[11px] text-muted-foreground">
                  {t('context.files')}: {item.files.join(', ')}
                </p>
              )}
            </div>
            <Button
              type="button"
              variant="outline"
              disabled={deleteMutation.isPending}
              aria-label={`${t('context.remove')}: ${item.summary}`}
              onClick={() => deleteMutation.mutate(item.id)}
            >
              {t('context.remove')}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

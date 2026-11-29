window.__ModuleLoader__.load({
  id: 'dsh-codex-compact',
  factory(require) {
    const zh = {
      'command.new.label': '新建会话',
      'command.new.description': '压缩当前对话，并用摘要开启一个新会话',
      'command.new.failed': '压缩当前对话失败，未新建会话',
    };
    const en = {
      'command.new.label': 'New session',
      'command.new.description': 'Compact this conversation and continue in a new session',
      'command.new.failed': 'Could not compact this conversation; no new session was created',
    };

    return {
      inject: ['commandUi', 'uiWorkspace', 'sessions', 'remote', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('codexCompact', { zh, en }), 'codex-compact: dictionaries');
        const t = ctx.locale.bind('codexCompact');
        const notify = (sessionId, text) => {
          const actx = ctx.sessions?.scope?.(sessionId);
          const conversation = actx?.get?.('conversation');
          conversation?.input?.for?.(actx)?.notify?.('error', text);
        };

        ctx.effect(() => ctx.commandUi.register({
          name: 'new',
          label: () => t('command.new.label'),
          description: () => t('command.new.description'),
          available: () => true,
          ui: {
            kind: 'action',
            run: (session) => {
              void (async () => {
                const sourceId = session.sessionId;
                const compact = await ctx.remote.commands.execute(sourceId, '/compact', []);
                if (!compact.ok) {
                  notify(sourceId, t('command.new.failed'));
                  return;
                }
                if (compact.value?.result?.kind === 'error') {
                  notify(sourceId, compact.value.result.text || t('command.new.failed'));
                  return;
                }
                const childId = await ctx.uiWorkspace.forkSession(sourceId);
                ctx.uiWorkspace.openSession(childId);
              })().catch((error) => {
                notify(session.sessionId, error instanceof Error ? error.message : String(error));
              });
            },
          },
        }), 'codex-compact: /new action');
      },
    };
  },
});

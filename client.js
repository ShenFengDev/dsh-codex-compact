window.__ModuleLoader__.load({
  id: 'dsh-codex-compact',
  factory(require) {
    const zh = {
      'command.new.label': '新建会话',
      'command.new.description': '压缩当前对话，静默开启无后缀的新会话，并归档原会话',
      'command.new.failed': '压缩当前对话失败，未新建会话',
    };
    const en = {
      'command.new.label': 'New session',
      'command.new.description': 'Compact this conversation, silently switch to an unsuffixed session, and archive the original',
      'command.new.failed': 'Could not compact this conversation; no new session was created',
    };

    return {
      inject: ['commandUi', 'uiWorkspace', 'sessions', 'workspaces', 'remote', 'remote.commands', 'locale'],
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
                const childId = await ctx.sessions.fork({ sessionId: sourceId, increaseTitle: false });
                ctx.uiWorkspace.openSession(childId);
                await ctx.workspaces.archiveSession(sourceId, { stopActivity: true });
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

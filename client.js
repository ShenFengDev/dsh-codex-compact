window.__ModuleLoader__.load({
  id: 'dsh-codex-compact',
  factory(require) {
    const zh = {
      'command.compact.failed': '压缩命令执行失败',
      'command.new.label': '新建会话',
      'command.new.description': '压缩当前对话，静默开启无后缀的新会话（继承置顶、模型与思考强度），并归档原会话',
      'command.new.failed': '压缩当前对话失败，未新建会话',
      'command.new.noCompletedTurn': '当前会话还没有已完成的对话轮次，请先完成一轮对话后再试',
      'command.new.modelFailed': '新会话已开启，但继承模型或思考强度失败：',
      'command.new.pinFailed': '新会话已开启，但继承置顶状态失败：',
    };
    const en = {
      'command.compact.failed': 'Could not execute compaction command',
      'command.new.label': 'New session',
      'command.new.description': 'Compact this conversation, silently switch to an unsuffixed session (preserving pin, model, and reasoning effort), and archive the original',
      'command.new.failed': 'Could not compact this conversation; no new session was created',
      'command.new.noCompletedTurn': 'This conversation has no completed turn to carry over yet',
      'command.new.modelFailed': 'Switched to the new session, but failed to inherit model or reasoning effort: ',
      'command.new.pinFailed': 'Switched to the new session, but failed to inherit pin state: ',
    };

    const errorText = (error) => (typeof error?.message === 'string' ? error.message : String(error));
    const normalizeSelection = (value) => {
      const provider = typeof value?.provider === 'string' ? value.provider.trim() : '';
      const model = typeof value?.model === 'string' ? value.model.trim() : '';
      if (!provider || !model) return null;
      const effort = typeof value?.reasoningEffort === 'string' ? value.reasoningEffort.trim() : '';
      return effort ? { provider, model, reasoningEffort: effort } : { provider, model };
    };

    return {
      inject: [
        'commandUi', 'uiWorkspace', 'sessions', 'workspaces', 'connection',
        'remote', 'remote.commands', 'remote.session',
        'locale',
      ],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('codexCompact', { zh, en }), 'codex-compact: dictionaries');
        const t = ctx.locale.bind('codexCompact');
        const notify = (sessionId, text) => {
          const actx = ctx.sessions?.scope?.(sessionId);
          const conversation = actx?.get?.('conversation');
          conversation?.input?.for?.(actx)?.notify?.('error', text);
        };
        const readModelSelection = (sessionId) => {
          let dirSnapshot;
          try {
            dirSnapshot = ctx.get?.('modelDirectories')?.directoryFor?.(sessionId)?.store?.getSnapshot?.();
          } catch {
            dirSnapshot = undefined;
          }
          const pending = normalizeSelection(dirSnapshot?.pending);
          if (pending) return pending;
          const bindingProjection = ctx.sessions?.binding?.(sessionId)?.session?.projections?.faceOf?.('modelSelection')?.getSnapshot?.();
          const fromBinding = normalizeSelection(bindingProjection?.next ?? bindingProjection?.lastUsed);
          if (fromBinding) return fromBinding;
          const listProjection = ctx.sessions?.list?.getSnapshot?.()?.byId?.[sessionId]?.projectionValues?.modelSelection;
          const fromList = normalizeSelection(listProjection?.next ?? listProjection?.lastUsed);
          if (fromList) return fromList;
          return normalizeSelection(dirSnapshot?.current);
        };

        ctx.effect(() => ctx.commandUi.decorate({
          name: 'compact',
          available: () => true,
          ui: {
            kind: 'action',
            run: (session) => {
              void (async () => {
                const sourceId = session.sessionId;
                const result = await ctx.remote.commands.execute(sourceId, '/compact', []);
                if (!result.ok) {
                  notify(sourceId, result.error?.message || t('command.compact.failed'));
                  return;
                }
                if (result.value === undefined) {
                  notify(sourceId, t('command.compact.failed'));
                }
              })().catch((error) => {
                notify(session.sessionId, errorText(error));
              });
            },
          },
        }), 'codex-compact: /compact model override');

        ctx.effect(() => ctx.commandUi.register({
          name: 'new',
          label: () => t('command.new.label'),
          description: () => t('command.new.description'),
          available: () => true,
          ui: {
            kind: 'action',
            run: (session) => {
              let activeSessionId = session.sessionId;
              void (async () => {
                const sourceId = session.sessionId;
                const initialModel = readModelSelection(sourceId);
                const compact = await ctx.remote.commands.execute(sourceId, '/compact', []);
                if (!compact.ok) {
                  notify(activeSessionId, compact.error?.message || t('command.new.failed'));
                  return;
                }
                if (compact.value?.result?.kind === 'error') {
                  notify(activeSessionId, compact.value.result.text || t('command.new.failed'));
                  return;
                }
                const wasPinned = ctx.workspaces?.list?.getSnapshot?.()?.pinnedSessionIds?.includes(sourceId) ?? false;
                const sourceModel = readModelSelection(sourceId) ?? initialModel;
                const childId = await ctx.sessions.fork({ sessionId: sourceId, increaseTitle: false });
                let modelWarning = null;
                if (sourceModel) {
                  try {
                    const applied = await ctx.remote?.session?.selectModel?.({
                      sessionId: childId,
                      provider: sourceModel.provider,
                      model: sourceModel.model,
                      ...(sourceModel.reasoningEffort === undefined ? {} : { reasoningEffort: sourceModel.reasoningEffort }),
                    });
                    if (applied && !applied.ok) {
                      modelWarning = t('command.new.modelFailed') + (applied.error?.message || applied.error?.code || 'unknown error');
                    }
                  } catch (modelError) {
                    modelWarning = t('command.new.modelFailed') + errorText(modelError);
                  }
                }
                ctx.uiWorkspace.openSession(childId);
                activeSessionId = childId;
                if (modelWarning) notify(activeSessionId, modelWarning);
                if (wasPinned) {
                  try {
                    await ctx.workspaces.pinSession(childId);
                  } catch (pinError) {
                    notify(activeSessionId, t('command.new.pinFailed') + errorText(pinError));
                  }
                }
                await ctx.workspaces.archiveSession(sourceId, { stopActivity: true });
              })().catch((error) => {
                const code = error?.rpcError?.code;
                const msg = errorText(error);
                if (code === 'session/fork-unavailable' || /no completed turn/i.test(msg)) {
                  notify(activeSessionId, t('command.new.noCompletedTurn'));
                  return;
                }
                notify(activeSessionId, msg);
              });
            },
          },
        }), 'codex-compact: /new action');

        // The compaction-model picker is rendered by the local suite's single
        // sidebar entry, which talks to this plugin over the /codex-compact RPC
        // channel. Registering our own sidebar row would duplicate that entry.
      },
    };
  },
});

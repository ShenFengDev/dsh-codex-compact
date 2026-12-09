window.__ModuleLoader__.load({
  id: 'dsh-codex-compact',
  factory(require) {
    const zh = {
      'command.compact.failed': '压缩命令执行失败',
      'command.new.label': '新建会话',
      'command.new.description': '切换到无后缀的新会话并重发上一条用户输入；继承置顶、模型与思考强度，并归档原会话',
      'command.new.failed': '新建会话失败',
      'command.new.noCompletedTurn': '当前会话还没有已完成的对话轮次，请先完成一轮对话后再试',
      'command.new.modelFailed': '新会话已开启，但继承模型或思考强度失败：',
      'command.new.pinFailed': '新会话已开启，但继承置顶状态失败：',
      'auto.compactFailed': '历史压缩失败，仍将新建会话：',
      'auto.compactInsufficient': '压缩后历史仍超过轮次预算，新会话可能再次触顶：',
      'auto.prepareFailed': '读取待重发输入失败，原会话已保留：',
      'auto.resendFailed': '新会话已开启，但重发失败，原输入仍保留在旧会话：',
    };
    const en = {
      'command.compact.failed': 'Could not execute compaction command',
      'command.new.label': 'New session',
      'command.new.description': 'Switch to an unsuffixed session and resend the previous user input; preserve pin, model and reasoning effort, and archive the original',
      'command.new.failed': 'Could not create a new session',
      'command.new.noCompletedTurn': 'This conversation has no completed turn to carry over yet',
      'command.new.modelFailed': 'Switched to the new session, but failed to inherit model or reasoning effort: ',
      'command.new.pinFailed': 'Switched to the new session, but failed to inherit pin state: ',
      'auto.compactFailed': 'History compaction failed; a new session will still be created: ',
      'auto.compactInsufficient': 'Compacted history still exceeds the turn budget; the new session may hit the limit again: ',
      'auto.prepareFailed': 'Could not read the input to resend; the original session is preserved: ',
      'auto.resendFailed': 'Opened the new session, but resend failed; the original input remains in the old session: ',
    };

    const errorText = (error) => (typeof error?.message === 'string' ? error.message : String(error));
    const isTurnLimitMessage = (text) => typeof text === 'string'
      && /session_turn_limit_exceeded|达到上限|reached 105 model turns|reached \d+ model turns/i.test(text);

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
        'uiConversation', 'locale',
      ],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('codexCompact', { zh, en }), 'codex-compact: dictionaries');
        const t = ctx.locale.bind('codexCompact');
        // DSH parks the model-retry row inside the collapsed "process" group,
        // so a retried step looks like the model restarted from scratch. Lift
        // it into the main turn flow so the retry reads as a continuation.
        ctx.effect(() => {
          const routes = ctx.uiConversation?.events?.forEvent?.('llm/retry');
          if (!routes) return;
          const originals = [];
          for (const route of routes) {
            const definition = route.definition;
            if (definition.kind !== 'model-retry' || typeof definition.buildViewNode !== 'function') continue;
            const build = definition.buildViewNode;
            definition.buildViewNode = context => {
              const node = build.call(definition, context);
              return node && node.groupTree === 'process' ? { ...node, groupTree: 'turn' } : node;
            };
            originals.push([definition, build]);
          }
          if (!originals.length) return;
          return () => { for (const [definition, build] of originals) definition.buildViewNode = build; };
        }, 'codex-compact: surface model retries in the main flow');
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

        const compacting = new Set();
        const recoveredInputs = new Set();
        const recoveredChildren = new Set();
        const newSession = (sourceId, { compact = false, resend = false, manual = false } = {}) => {
          let activeSessionId = sourceId;
          return (async () => {
            let recovery;
            let recoveryKey;
            if (resend) {
              const prepared = await ctx.connection.rpc.call('/codex-compact', 'prepare-recovery', {
                sessionId: sourceId,
                ...(manual ? { trigger: 'manual' } : {}),
              });
              if (!prepared.ok) {
                notify(sourceId, t('auto.prepareFailed') + prepared.error.message);
                return;
              }
              recovery = prepared.value;
              if (!manual) {
                recoveryKey = JSON.stringify([sourceId, recovery.messageId]);
                if (recoveredInputs.has(recoveryKey)) return;
              }
            }
            let forkBoundary;
            if (compact) {
              let compactCommandId;
              try {
                const result = await ctx.remote.commands.execute(sourceId, '/compact', []);
                if (result.ok) compactCommandId = result.value?.commandId;
                if (!result.ok || result.value === undefined || result.value.result?.kind === 'error') {
                  const detail = !result.ok ? result.error?.message : result.value?.result?.text;
                  notify(sourceId, t('auto.compactFailed') + (detail || t('command.compact.failed')));
                }
              } catch (error) {
                notify(sourceId, t('auto.compactFailed') + errorText(error));
              }
              const boundary = await ctx.connection.rpc.call('/codex-compact', 'recovery-boundary', {
                sessionId: sourceId,
                ...(compactCommandId === undefined ? {} : { commandId: compactCommandId }),
              });
              if (boundary.ok) {
                forkBoundary = boundary.value.atSeq;
                // Compaction reported success but left more assistant turns than
                // the ceiling allows, so the child would hit the same limit.
                // Tell the user now instead of forking into the same wall.
                const carried = boundary.value.carriedModelTurns;
                const budget = boundary.value.budget;
                if (Number.isSafeInteger(carried) && Number.isSafeInteger(budget) && carried >= budget) {
                  notify(sourceId, t('auto.compactInsufficient') + `${carried}/${budget}`);
                }
              } else notify(sourceId, t('auto.compactFailed') + boundary.error.message);
            }
            const wasPinned = ctx.workspaces?.list?.getSnapshot?.()?.pinnedSessionIds?.includes(sourceId) ?? false;
            const sourceModel = readModelSelection(sourceId);
            const childId = await ctx.sessions.fork({
              sessionId: sourceId,
              increaseTitle: false,
              ...(forkBoundary === undefined ? {} : { atSeq: forkBoundary }),
            });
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
            try {
              await ctx.workspaces.archiveSession(sourceId, { stopActivity: true });
            } catch (error) {
              notify(activeSessionId, errorText(error));
            }
            if (recovery) {
              try {
                const result = await ctx.connection.rpc.call('/codex-compact', 'resend-recovery', { sessionId: childId, ...recovery });
                if (!result.ok) notify(activeSessionId, t('auto.resendFailed') + result.error.message);
              } catch (error) {
                notify(activeSessionId, t('auto.resendFailed') + errorText(error));
              }
            }
            if (recoveryKey) {
              recoveredInputs.add(recoveryKey);
              recoveredChildren.add(childId);
            }
            return childId;
          })().catch((error) => {
            const code = error?.rpcError?.code;
            const msg = errorText(error);
            if (code === 'session/fork-unavailable' || /no completed turn/i.test(msg)) {
              notify(activeSessionId, t('command.new.noCompletedTurn'));
              return;
            }
            notify(activeSessionId, msg);
          });
        };

        ctx.effect(() => {
          const autoSessions = new Set();
          const dispose = ctx.remote?.$on?.('api-session/error', (sessionId, message) => {
            if (!sessionId || !isTurnLimitMessage(message) || autoSessions.has(sessionId) || recoveredChildren.has(sessionId)) return;
            autoSessions.add(sessionId);
            void newSession(sessionId, { compact: true, resend: true }).finally(() => {
              autoSessions.delete(sessionId);
            });
          });
          return () => { if (typeof dispose === 'function') dispose(); };
        }, 'codex-compact: auto turn-limit recovery');

        ctx.effect(() => ctx.commandUi.decorate({
          name: 'compact',
          available: () => true,
          ui: {
            kind: 'action',
            run: (session) => {
              const sessionId = session.sessionId;
              if (compacting.has(sessionId)) return;
              compacting.add(sessionId);
              void (async () => {
                const result = await ctx.remote.commands.execute(sessionId, '/compact', []);
                if (!result.ok) {
                  notify(sessionId, result.error?.message || t('command.compact.failed'));
                  return;
                }
                if (result.value === undefined) {
                  notify(sessionId, t('command.compact.failed'));
                }
              })().catch((error) => {
                notify(sessionId, errorText(error));
              }).finally(() => {
                compacting.delete(sessionId);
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
            run: (session) => { void newSession(session.sessionId, { compact: false, resend: true, manual: true }); },
          },
        }), 'codex-compact: /new action');

        // The compaction-model picker is rendered by the local suite's single
        // sidebar entry, which talks to this plugin over the /codex-compact RPC
        // channel. Registering our own sidebar row would duplicate that entry.
      },
    };
  },
});

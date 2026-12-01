window.__ModuleLoader__.load({
  id: 'dsh-codex-compact',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const PANEL_ID = 'codex-compact-model';

    const zh = {
      'command.compact.failed': '压缩命令执行失败',
      'command.new.label': '新建会话',
      'command.new.description': '压缩当前对话，静默开启无后缀的新会话（继承置顶），并归档原会话',
      'command.new.failed': '压缩当前对话失败，未新建会话',
      'command.new.noCompletedTurn': '当前会话还没有已完成的对话轮次，请先完成一轮对话后再试',
      'command.new.pinFailed': '新会话已开启，但继承置顶状态失败：',
      'panel.label': '压缩模型',
      'panel.title': '压缩使用的模型',
      'panel.hint': '选择 /compact 与 /new 生成摘要时使用的模型。仅影响摘要调用，不改变对话模型。',
      'panel.default': '跟随会话（默认）',
      'panel.current': '当前：',
      'panel.loading': '正在读取模型列表…',
      'panel.empty': '没有可用的模型',
      'panel.error': '读取模型列表失败：',
      'panel.retry': '重试',
    };
    const en = {
      'command.compact.failed': 'Could not execute compaction command',
      'command.new.label': 'New session',
      'command.new.description': 'Compact this conversation, silently switch to an unsuffixed session (preserving pin), and archive the original',
      'command.new.failed': 'Could not compact this conversation; no new session was created',
      'command.new.noCompletedTurn': 'This conversation has no completed turn to carry over yet',
      'command.new.pinFailed': 'Switched to the new session, but failed to inherit pin state: ',
      'panel.label': 'Compact model',
      'panel.title': 'Model used for compaction',
      'panel.hint': 'Choose the model used to summarize for /compact and /new. This affects only the summary call, not the chat model.',
      'panel.default': 'Follow session (default)',
      'panel.current': 'Current: ',
      'panel.loading': 'Loading models…',
      'panel.empty': 'No models available',
      'panel.error': 'Failed to load models: ',
      'panel.retry': 'Retry',
    };

    const errorText = (error) => (typeof error?.message === 'string' ? error.message : String(error));
    // The Host owns the selection (profile patch); the browser keeps no copy.
    let selection = null;

    async function readHostSelection(connection) {
      const result = await connection.rpc.call('/codex-compact', 'get', {}, undefined);
      if (!result.ok) throw new Error(result.error?.message ?? 'codex-compact get failed');
      selection = result.value?.route ?? null;
      return selection;
    }

    async function writeHostSelection(connection, value) {
      const result = await connection.rpc.call('/codex-compact', 'set', value, undefined);
      if (!result.ok) throw new Error(result.error?.message ?? 'codex-compact set failed');
      selection = result.value?.route ?? null;
      return selection;
    }

    function ModelIcon({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M4 7h10a4 4 0 0 1 0 8h-3m-7-4h7a4 4 0 0 1 0 8H4', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }));
    }

    function CompactionModelPanel({ store, onSelect, onReload, t }) {
      const { models, status, error, selected } = React.useSyncExternalStore(
        store.subscribe,
        store.getSnapshot,
        store.getSnapshot,
      );
      const groups = React.useMemo(() => {
        const list = models?.groups ?? [];
        return list
          .map(group => ({
            id: group.id,
            name: group.name ?? group.id,
            models: (group.models ?? []).map(model => ({
              provider: group.id,
              model: model.id,
              name: model.name ?? model.id,
            })),
          }))
          .filter(group => group.models.length > 0);
      }, [models]);
      const current = selected ? `${selected.provider}/${selected.model}` : t('panel.default');

      return h('div', {
        style: {
          height: '100%',
          overflow: 'auto',
          color: 'var(--dsw-alias-label-primary)',
          background: 'var(--dsw-alias-bg-base)',
        },
      },
        h('div', {
          style: {
            padding: 'calc(28px + var(--dsh-frame-top-clearance, 0px)) clamp(20px, 4vw, 48px) 48px',
            maxWidth: '720px',
            margin: '0 auto',
            fontFamily: 'inherit',
          },
        },
          h('h1', { style: { margin: '0 0 8px', fontSize: '20px', lineHeight: '28px', fontWeight: 500 } }, t('panel.title')),
          h('p', { style: { margin: '0 0 16px', fontSize: '14px', color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.85, lineHeight: 1.5 } }, t('panel.hint')),
          h('div', { style: { marginBottom: '14px', fontSize: '13px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('panel.current') + current),
          h('label', {
            style: {
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '10px 12px',
              border: !selected ? '1px solid var(--dsw-alias-border-selected)' : '1px solid var(--dsw-alias-border-l2)',
              borderRadius: '8px', marginBottom: '16px', cursor: 'pointer',
              background: !selected ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
            },
          },
            h('span', null, t('panel.default')),
            h('input', {
              type: 'radio', name: 'codex-compact-model', checked: !selected,
              onChange: () => onSelect(null),
            })),
          status === 'loading' && groups.length === 0
            ? h('p', { style: { color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('panel.loading'))
            : status === 'error' && groups.length === 0
              ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
                h('span', { style: { color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('panel.error') + (error ?? '')),
                h('button', {
                  type: 'button',
                  onClick: onReload,
                  style: {
                    padding: '4px 12px', borderRadius: '6px', cursor: 'pointer',
                    border: '1px solid var(--dsw-alias-border-l3)',
                    background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
                  },
                }, t('panel.retry')))
              : groups.length === 0
                ? h('p', { style: { color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('panel.empty'))
                : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
                  groups.map(group => h('div', { key: group.id, style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                    h('div', {
                      style: { fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary, inherit)', paddingLeft: '2px' },
                    }, `${group.name} (${group.id})`),
                    group.models.map(item => {
                      const active = selected?.provider === item.provider && selected?.model === item.model;
                      return h('label', {
                        key: `${item.provider}/${item.model}`,
                        style: {
                          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                          padding: '8px 12px',
                          border: active ? '1px solid var(--dsw-alias-border-selected)' : '1px solid var(--dsw-alias-border-l2)',
                          borderRadius: '8px', cursor: 'pointer',
                          background: active ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
                        },
                      },
                        h('span', { title: `${group.name} / ${item.model}` }, `${item.name} (${item.model})`),
                        h('input', {
                          type: 'radio', name: 'codex-compact-model', checked: active,
                          onChange: () => onSelect({ provider: item.provider, model: item.model }),
                        }));
                    }))))),
      );
    }

    return {
      inject: [
        'commandUi', 'uiWorkspace', 'sessions', 'workspaces', 'connection',
        'remote', 'remote.commands', 'remote.session',
        'slots', 'locale',
      ],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('codexCompact', { zh, en }), 'codex-compact: dictionaries');
        const t = ctx.locale.bind('codexCompact');
        const notify = (sessionId, text) => {
          const actx = ctx.sessions?.scope?.(sessionId);
          const conversation = actx?.get?.('conversation');
          conversation?.input?.for?.(actx)?.notify?.('error', text);
        };

        let snapshot = {
          models: null,
          status: 'loading',
          error: null,
          selected: selection,
        };
        const listeners = new Set();
        const setState = (patch) => {
          snapshot = { ...snapshot, ...patch };
          for (const listener of [...listeners]) listener();
        };
        const store = {
          subscribe: (listener) => {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
          },
          getSnapshot: () => snapshot,
        };

        let loadToken = 0;
        const loadCatalog = () => {
          const remoteSession = ctx.remote?.session;
          if (!remoteSession?.modelCatalog) {
            setState({ status: 'error', error: 'modelCatalog unavailable' });
            return;
          }
          const token = ++loadToken;
          setState({ status: 'loading', error: null });
          void readHostSelection(ctx.connection)
            .then((route) => { if (token === loadToken) setState({ selected: route }); })
            .catch((error) => { if (token === loadToken) setState({ error: errorText(error) }); });
          void remoteSession.modelCatalog().then(response => {
            if (token !== loadToken) return;
            if (response?.ok) {
              setState({ models: response.value, status: 'ready', error: null });
            } else {
              const detail = response?.error?.message ?? response?.error?.code ?? 'unknown error';
              setState({ status: 'error', error: detail });
            }
          }).catch(error => {
            if (token !== loadToken) return;
            setState({ status: 'error', error: errorText(error) });
          });
        };

        ctx.effect(() => {
          loadCatalog();
          const disposers = [];
          const watchRemote = (event, handler) => {
            const dispose = ctx.remote?.$on?.(event, handler);
            if (typeof dispose === 'function') disposers.push(dispose);
          };
          for (const event of [
            'llm/models-updated',
            'llm/adapters-updated',
            'settings/document-updated',
            'credentials/record-updated',
            'credentials/reference-updated',
          ]) {
            watchRemote(event, loadCatalog);
          }
          const offReset = ctx.on?.('connection/reset', loadCatalog);
          if (typeof offReset === 'function') disposers.push(offReset);
          return () => {
            loadToken += 1;
            for (const dispose of disposers) dispose();
          };
        }, 'codex-compact: model catalog');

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
                const childId = await ctx.sessions.fork({ sessionId: sourceId, increaseTitle: false });
                ctx.uiWorkspace.openSession(childId);
                activeSessionId = childId;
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

        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: 'codexCompact',
          inject: () => ({
            store,
            t,
            onReload: loadCatalog,
            onSelect: (value) => {
              void (async () => {
                try {
                  const saved = await writeHostSelection(ctx.connection, value);
                  setState({ selected: saved, error: null });
                } catch (error) {
                  setState({ error: errorText(error) });
                }
              })();
            },
          }),
        }, CompactionModelPanel)), 'codex-compact: model panel');

        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 50,
          locale: 'codexCompact',
          label: () => t('panel.label'),
        }, ModelIcon)), 'codex-compact: model panel entry');
      },
    };
  },
});

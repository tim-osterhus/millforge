import {CustomEditor, type ExtensionFactory} from '@earendil-works/pi-coding-agent';
import type {Campaigns} from './interactive-campaigns.js';

const blocked = new Set([
  '/login', '/logout', '/trust', '/model', '/scoped-models', '/settings',
  '/resume', '/import', '/export', '/fork', '/clone', '/share', '/bug', '/reload',
]);

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export interface SessionInfo {profileDir: string; profileLabel: string; pi: {version: string; state: string; root: string}}

export function millforgeExtension({profileDir, profileLabel, pi: installed}: SessionInfo, campaigns: Campaigns): ExtensionFactory {
  return pi => {
    pi.registerCommand('millforge', {
      description: 'Show Millforge session, choose a profile, run a Harness² campaign',
      getArgumentCompletions: prefix => ['profile', 'select', 'harness2'].filter(value => value.startsWith(prefix))
        .map(value => ({value, label: value})),
      handler: async (args, ctx) => {
        if (ctx.mode !== 'tui') return;
        const [topic = '', ...rest] = args.trim().split(/\s+/), given = rest.length ? campaigns.resolve(args.trim().slice(topic.length)) : undefined;
        const profile = [
          `Pi ${installed.version} (${installed.state}) in ${JSON.stringify(installed.root)}`,
          `Profile directory ${JSON.stringify(profileDir)}`,
          `Model ${ctx.model?.provider ?? ''}/${ctx.model?.id ?? ''} (${ctx.thinkingLevel ?? 'off'})`,
          `Tools ${pi.getActiveTools().join(', ') || 'none'}`,
          `millforge profile validate ${quote(profileDir)}`,
          'millforge inspect --run DIR',
        ];
        const harness = [
          'Harness²',
          'millforge optimize inspect --campaign DIR',
          'millforge optimize prepare --campaign campaign.json --output DIR --optimizer-bin ABS',
          'Obtain the campaign execution approval before running.',
          'millforge optimize run --campaign DIR --approval approval.json --optimizer-bin ABS',
          'millforge optimize assess --campaign DIR --evidence evidence.json --output ASSESSMENT',
          'Review the assessment. Obtain exact owner approval before adoption.',
          'millforge optimize adopt --campaign DIR --report report.json --approval adoption.json --destination DEST',
          'The CLI checks optimizer availability and compatibility on invocation.',
        ];
        if (topic === 'select') await campaigns.select(given);
        else if (topic === 'harness2') await (given ? campaigns.open(given) : campaigns.menu(harness.join('\n')));
        else if (topic === '' || topic === 'profile' && !given) ctx.ui.notify((topic ? profile : [...profile, '', ...harness]).join('\n'), 'info');
        else ctx.ui.notify('Use /millforge, /millforge profile, /millforge select or /millforge harness2.', 'warning');
      },
    });

    pi.on('session_start', (_event, ctx) => {
      if (ctx.mode !== 'tui') return;
      // A new session has a new interface. A running campaign reports to the current one.
      campaigns.ui = ctx.ui;
      ctx.ui.setStatus('millforge-profile', `Millforge in-memory session · ${profileLabel} · Pi ${installed.version}`);
      // Keep Pi's native editor and key handlers. The public editor factory lets us guard
      // stock submit actions before Pi dispatches them, including completed or pasted text.
      ctx.ui.setEditorComponent((tui, theme, keys) => {
        const editor = new CustomEditor(tui, theme, keys, {embedWorkingStatus: true});
        let submit: ((text: string) => void) | undefined;
        Object.defineProperty(editor, 'onSubmit', {
          get: () => submit,
          set: (handler: ((text: string) => void) | undefined) => {
            submit = handler && (text => {
              const command = text.trim().split(/\s+/, 1)[0]!;
              if (blocked.has(command)) {
                ctx.ui.notify(`${command} is unavailable in a profile-scoped Millforge TUI.`, 'warning');
                editor.setText('');
                return;
              }
              handler(text);
            });
          },
        });
        return editor;
      });
    });
    pi.on('session_before_switch', event => event.reason === 'new' ? undefined : {cancel: true});
    pi.on('session_before_fork', () => ({cancel: true}));
  };
}

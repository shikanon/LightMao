import type { CloudBootstrap, LocalBootstrap, Run, RunEvent, SessionView } from '../../../../packages/shared/types';
import { capabilityPaused, resolveExpertTeam, skillAvailable } from '../../../../packages/shared/expert-teams.ts';

export type VoiceTask = { id: string; command: string; cancel?: boolean };
export type VoiceUpdate = { id: string; status: 'running' | 'completed' | 'error'; text: string };
export type VoiceWorkspace = {
  cloud?: Pick<CloudBootstrap, 'user' | 'arkConfigured' | 'skills' | 'plugins'>;
  local?: Pick<LocalBootstrap, 'personalModel' | 'runtime' | 'projects'>;
  session?: Pick<SessionView, 'id' | 'projectId' | 'archivedAt' | 'activeRunId' | 'expertTeamChoice' | 'boardPending' | 'browserMode'>;
};

function voiceTurn({ cloud, local, session }: VoiceWorkspace, command: string, owner: string) {
  if (!cloud || !owner || owner !== cloud.user.id) throw Error('请先登录 LightMao');
  if (!local?.runtime.online) throw Error('本地 Agent 未连接');
  if (!session || session.archivedAt) throw Error('请先在 LightMao 选择可用会话');
  if (session.activeRunId || session.boardPending) throw Error('当前会话有任务在执行，请稍后再试');
  const project = local.projects.find(p => p.id === session.projectId);
  if (!project || project.access === 'revoked' || project.status === 'archived')
    throw Error('当前项目不可用，请切换项目');
  if (!cloud.arkConfigured && !local.personalModel?.enabled) throw Error('请先在 LightMao 配置 Agent 模型');
  const prompt = command.trim();
  if (!prompt || prompt.length > 16000) throw Error('请重新说一句简短的操作指令');

  // Same authorization and team scope as a typed act turn. Selecting the
  // existing guide lets the loader discover controls for short spoken requests.
  const expertTeamChoice = session.expertTeamChoice ?? 'project';
  const team = resolveExpertTeam(expertTeamChoice, project.expertTeamId);
  const guide = project.access === 'write' &&
    !capabilityPaused(project.capabilityPauses, 'plugins', 'computer-use') &&
    cloud.plugins.some(p => p.id === 'computer-use' && p.enabled && p.installed && p.available !== false) &&
    cloud.skills.find(s => s.origin === 'cloud' && s.slug === 'computer-use' &&
      skillAvailable(s, project.id, team, project.capabilityPauses));
  return {
    sessionId: session.id, projectId: project.id,
    body: {
      mode: 'ark', workMode: 'act', prompt, expertTeamChoice, expertTeamScope: 'turn',
      skillIds: guide ? [guide.id] : [],
    },
  };
}

function progress({ type, data }: RunEvent) {
  if (type === 'decision.requested') return '请在 LightMao 会话里选择下一步';
  if (type === 'decision.answered') return '正在继续执行';
  if (type === 'tool.started') {
    if (data.name === 'browser_action' || data.name === 'computer_session') {
      if ((data.args as { action?: string })?.action === 'handoff') return '请在 LightMao 完成接管操作';
    }
    if (data.name === 'computer_observe') return '正在查看窗口';
    if (data.name === 'computer_action') return '正在操作应用';
    if (String(data.name).startsWith('browser_')) return '正在操作浏览器';
    return '正在执行任务';
  }
  if (type === 'tool.finished' && data.isError && (data.detail as { systemPermission?: string })?.systemPermission)
    return '请在 LightMao 检查系统权限';
}

type Host = {
  context: () => VoiceWorkspace;
  owner: () => string;
  update: (event: VoiceUpdate) => void;
  start: (session: string, body: ReturnType<typeof voiceTurn>['body']) => Promise<Run>;
  watch: (id: string, event: (e: RunEvent) => void, signal: AbortSignal) => Promise<void>;
  read: (id: string, signal: AbortSignal) => Promise<Run>;
  stop: (id: string) => Promise<void>;
  refresh: () => void;
};

// One microphone command owns one run. It never steers or stops an existing
// chat run, and never reads or clears drafts, selections or attachments.
export function createVoiceAgent(host: Host) {
  let active: { id: string; controller: AbortController } | undefined;
  const seen = new Set<string>();
  const cancel = () => active?.controller.abort();
  async function receive({ id, command, cancel: requested }: VoiceTask) {
    if (requested) {
      if (active?.id === id) cancel();
      return;
    }
    if (!id || seen.has(id)) return;
    seen.add(id);
    if (seen.size > 100) seen.delete(seen.values().next().value!);
    const report = (status: VoiceUpdate['status'], text: string) =>
      host.update({ id, status, text: text.replace(/\s+/g, ' ').trim().slice(0, 240) });
    if (active) return report('error', '上一条语音任务还在执行');
    const owner = host.owner();
    const controller = new AbortController();
    const { signal } = controller;
    active = { id, controller };
    let run: Run | undefined;
    try {
      const turn = voiceTurn(host.context(), command, owner);
      report('running', '正在交给 LightMao');
      // Do not abort the POST: a pending cancellation needs the new run ID.
      const started = await host.start(turn.sessionId, turn.body);
      if (started.sessionId !== turn.sessionId || started.projectId !== turn.projectId || !started.id)
        throw Error('任务与当前会话不匹配，请查看 LightMao');
      run = started;
      if (owner !== host.owner()) throw Error('账号已切换，请在原会话检查任务');
      if (run.status === 'running') {
        signal.throwIfAborted();
        host.refresh();
        let last = '正在执行任务';
        report('running', last);
        await host.watch(run.id, e => {
          if (signal.aborted || owner !== host.owner() || e.runId !== started.id) return;
          const text = progress(e);
          if (text && text !== last) report('running', last = text);
        }, signal);
        signal.throwIfAborted();
        if (owner !== host.owner()) throw Error('账号已切换，请在原会话检查任务');
        run = await host.read(run.id, signal);
      }
      if (owner !== host.owner()) throw Error('账号已切换，请在原会话检查任务');
      if (run.status === 'completed') report('completed', run.text.trim() || '本轮已结束，请在 LightMao 查看结果');
      else report('error', run.error || (run.status === 'cancelled' ? '任务已停止' : '请在 LightMao 查看任务状态'));
    } catch (error) {
      if (signal.aborted && run?.status === 'running' && owner === host.owner()) {
        try {
          await host.stop(run.id);
          report('error', '已停止语音任务');
        } catch {
          report('error', '未能确认停止，请在 LightMao 检查任务');
        }
      } else {
        report('error', error instanceof Error && !signal.aborted ? error.message : '请在原会话检查任务状态');
      }
    } finally {
      active = undefined;
      if (owner && run && owner === host.owner()) host.refresh();
    }
  }
  return { receive, cancel };
}

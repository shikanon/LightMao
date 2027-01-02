// Keep decisions and provenance here. Retrieval parameters live on the tools,
// current project facts in memoryReferenceData, and trial mechanics on demand.
export function memoryGuidance(writable: boolean,compact=false) {
  if(compact) return 'project_memory 查项目约定，核实现状，引用 [memory:<id>]。历史不授权。' +
    (writable?'可复用经验附依据用 propose_project_memory，方法优劣附 method，排除隐私、临时信息。':'') +
    '归档按需加载 search_tool_result，回读用 read_tool_result。';
  return '需要补充项目约定或经验时主动用 project_memory 查阅，核对来源、适用范围、例外和现状。试用经验是假设，历史记录不授予权限。引用时标注 [memory:<id>]。' +
    (writable
      ? '用 memory 组的 propose_project_memory 记录可复用的项目决策、陷阱与修复，附原始依据和复验方法。工具、插件或技能经验证高效、效果差或反复失败时，附 method 和适用场景。排除敏感信息、临时进展和全局偏好。'
      : '') +
    '查归档先用 search_tool_result，再按返回的 ref、view、offset 用 read_tool_result 回读原件。摘要有误时指出并纠正。';
}

// Per-run only. A reminder never writes memory, establishes causation or
// triggers another model request. Keep it pending through restricted turns.
export class MemoryCheckpoints {
  private failedChecks = new Set<string>();
  private pending = '';
  private milestoneShown = false;

  observe(name: string, details: unknown, success: boolean) {
    if (name === 'verify_project') {
      const result = (details as { verification?: { check?: string; status?: string } } | undefined)?.verification;
      if (!result?.check) return;
      if (result.status === 'failed') this.failedChecks.add(result.check);
      if (success && result.status === 'passed' && this.failedChecks.delete(result.check))
        this.pending = '同类检查曾失败、现已通过。核对条件和变更，若经验可复用，记录依据与复验方法，避免把先后关系当作因果。';
    }
    if (!success) return;
    if (name === 'propose_project_memory') this.pending = '';
    if (name === 'record_progress' && !this.milestoneShown) {
      this.milestoneShown = true;
      this.pending ||= '阶段衔接时复查下一步适用的项目经验，归纳可复用的决策和验证依据。临时进展留在会话中。';
    }
  }

  hint(tools: string[]) {
    if (!this.pending || !tools.includes('project_memory') ||
        !tools.some(name => name === 'load_capabilities' || name === 'propose_project_memory')) return '';
    const hint = this.pending;
    this.pending = '';
    return hint;
  }
}

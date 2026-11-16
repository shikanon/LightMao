import { resourcePath } from './resource-leases.ts';
import { readGameAssetDeclarations } from './game-asset-declarations.ts';
import { gameReferenceProductionContractGuide } from './game-reference-production-guidance.ts';

export const provisionalGameContractDebt =
  '语义校核未形成有效结论，此次仅按规范用户目标和真实参考制作可观测基线；不把校核格式错误当作需求，不声称参考已还原或主Goal已完成。主Agent须核查真实交付、实际试玩及当前源码的视觉效果，原有最终验收与未知任务保护仍适用。';

export function withProvisionalDeliveryDebt(delivery: string) {
  return delivery + '\n语义校核欠项：' + provisionalGameContractDebt;
}

export interface GameContractFormatIssue {
  path: string;
  detail: string;
}
export class GameContractFormatError extends Error {
  readonly issues: GameContractFormatIssue[];
  constructor(issues: GameContractFormatIssue[]) {
    const bounded = issues
      .slice(0, 12)
      .map(({ path, detail }) => ({ path: path.slice(0, 240), detail: detail.slice(0, 1000) }));
    super(bounded.map((issue) => `${issue.path}: ${issue.detail}`).join('；'));
    this.name = 'GameContractFormatError';
    this.issues = bounded;
  }
}
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Shape guidance only: never supplies observations, user constraints or approval. */
export const gameContractFormatGuide = [
  '顶层observedFacts（或facts）必须是非空数组，不放在reference等嵌套对象内：逐项填写实际参考观察及来源；未知和实现假设另列，不能编造事实。',
  'entry（或entryPoint）为单个相对文件路径字符串，例如Web用index.html，Godot用project.godot；不要填写{html,main,style}对象。',
  '顶层modules（或interfaces）为非空对象，不能写为数组。path只能是一个具体文件；同一职责的多文件用paths数组，例如main:{paths:["index.html","styles.css","src/main.js"],owner:"main"}。不要用加号、逗号或顿号把文件名拼在一个字符串里。gameplay/等目录不能作为模块文件。',
  '主Agent负责唯一entry、引擎必需入口和明确归main的接线模块。其他具体模块优先尊重显式gameplay/framework owner；嵌套index/main/boot文件名不改变已声明的角色。不可接受的owner、重复归属及将全局入口分给子角色会显式报错。frozen/status/goalId等自填字段不能代替宿主格式校验、实际写入见证或领域审查。',
  'Godot的project.godot不包含场景或脚本的写入职责：初始冻结前在modules中声明实际启动场景（.tscn或.scn）和所需接线文件及owner；例如main:{paths:["project.godot","scenes/Opening.tscn","scripts/bootstrap.gd"],owner:"main"}，实际名称由工程决定，不强制单独脚本。按配置→启动场景→实际模块核对引用链，不能等派工后才补场景职责；声明文件只规划分工，不证明该场景存在、模块已接入或可运行。Web仍按其真实入口和模块声明。',
  '游戏逻辑和渲染等可并行实现的模块分别明确owner为gameplay和framework（也兼容role:前缀）。具体文件契约只委派实际分配了模块的角色；某角色未分配文件时不会另造默认实现或占运行席位。需要并行实现时请在modules中明确其文件和owner。仅语义接口的旧契约仍兼容独立默认目录，不能与主入口或main模块重叠。',
  '跨模块事件另约定生产/消费文件和方法、实参形状、每个字段的类型/实体ID/单位及嵌套层级；单Dictionary与位置参数必须区分。events名称数组仍兼容，但名称列表不能作为payload一致性证据。冻结约定不能代替原生信号与实际消费核对，也不扩大模块写权限。',
  '需要消费本轮上游产物时，在具体模块中声明dependsOn:[模块key或生产文件路径]，或在events对象中声明producer:{path}与consumers:[{path}]。宿主按明确文件owner等待Main核验集成后再创建下游新快照；不按接口名或文字推测依赖。角色内依赖由同一任务实现，跨角色循环、缺少生产者或消费未核验Main产物须先协调契约。',
  '可用functionalSlices声明可玩切片。每项含稳定id、title、engine:web或godot、完整moduleIds、eventIds、integrationPaths（含唯一Main入口）、initialConditions、playerInputs、checks和unknowns。输入含id、intent、当前可观测actionId、operation（Web支持CLICK/PRESS_KEY/TYPE_TEXT/SELECT；Godot仅PRESS_KEY）及when。条件用{field,op,value}，op为eq/neq/gte/lte/truthy；比较不能省略value。每个输入均需behavior/render/audio检查，包含id、inputIds、expectation。behavior含assertion和expectedEvidence:original-state-observation；render含captureTargetId、when和expectedEvidence:original-rendered-pixels；audio含when、expectedSignal:audible或silent、expectedEvidence:original-pcm。模块需覆盖全部真实依赖；事件须有完整path/method/payload。切片声明不提供运行时ID或sourceSha256，不证明画面、声音、事件身份、音画同步或整款验收。',
  '素材清单使用assets.slots（兼容顶层assetSlots），只声明一份集合。每项保留slot、path、use与required；slot可用hero.idle等命名空间。required未填保持未知；显式runtimePaths只用于核实后的替代路径，不推断身份或授予写权。',
  gameReferenceProductionContractGuide,
] as const;

export function assertGameContractFormat(value: unknown, engine: 'web' | 'godot') {
  if (!object(value))
    throw new GameContractFormatError([{ path: '/', detail: '开发契约必须是JSON对象' }]);
  const issues: GameContractFormatIssue[] = [];
  const add = (path: string, detail: string) => {
    if (issues.length < 12) issues.push({ path: path.slice(0, 240), detail });
  };
  const facts = value.observedFacts ?? value.facts;
  if (
    !Array.isArray(facts) ||
    !facts.length ||
    !facts.every((fact) =>
      typeof fact === 'string' ? !!fact.trim() : object(fact) && Object.keys(fact).length > 0,
    )
  )
    add(
      '/observedFacts',
      '尚缺实际观察事实；需要非空observedFacts或facts数组，先理解参考并记录来源。',
    );
  const modules = value.modules ?? value.interfaces;
  if (!object(modules) || !Object.keys(modules).length)
    add('/modules', '尚缺模块/API约定；需要非空modules或interfaces对象。');
  function file(path: unknown, pointer: string) {
    if (typeof path !== 'string' || !path.trim()) {
      add(pointer, '必须是具体文件的相对路径字符串，不能是对象、数组或空值。');
      return;
    }
    const pieces = path.split(/\s+(?:\+|&|and|和)\s+|\s*[,，、;；]\s*/iu);
    if (pieces.length > 1 && pieces.every((piece) => /\.[a-z0-9]{1,12}$/iu.test(piece))) {
      add(
        pointer,
        pointer === '/entry'
          ? '唯一入口必须是一个具体文件。其余接线文件应在modules中声明。'
          : '一个路径字段只能指向一个文件。此字符串包含多个文件；请在paths数组逐项列出，或为每个文件单独声明模块。',
      );
      return;
    }
    try {
      resourcePath(path);
      if (path.trim() !== path) add(pointer, '路径字符串不得有首尾空白。');
      if (path.endsWith('/')) add(pointer, '路径需指向具体文件，不能只声明目录。');
    } catch {
      add(pointer, '路径必须在当前工程内，不得绝对定位或越出目录。');
    }
  }
  file(
    value.entry ?? value.entryPoint ?? (engine === 'godot' ? 'project.godot' : 'index.html'),
    '/entry',
  );
  if (object(modules))
    for (const [key, api] of Object.entries(modules)) {
      const pointer = '/modules/' + key.replace(/~/g, '~0').replace(/\//g, '~1');
      if (object(api) && api.paths !== undefined) {
        if (api.path !== undefined)
          add(pointer, 'path与paths只能选一项，避免给同一模块声明冲突的文件范围。');
        if (!Array.isArray(api.paths) || !api.paths.length || api.paths.length > 16)
          add(pointer + '/paths', '必须是1–16项具体相对文件路径的数组。');
        else {
          for (const [index, path] of api.paths.entries()) file(path, pointer + '/paths/' + index);
          if (new Set(api.paths).size !== api.paths.length)
            add(pointer + '/paths', '文件清单不能重复。');
        }
      } else if (object(api) && api.path !== undefined) file(api.path, pointer + '/path');
      else if (/[/.]/.test(key)) file(key, pointer);
      // Semantic module names remain compatible; the host assigns isolated role
      // directories. This is not authority to create a second game entry.
    }
  // A concrete Godot configuration is not itself a runnable scene. Detect the
  // missing declaration before the normal review and frozen dispatch, without
  // guessing a scene path, granting ownership, or requiring a separate script.
  // Semantic interfaces retain their existing compatibility boundary.
  if (engine === 'godot' &&
      (value.entry ?? value.entryPoint ?? 'project.godot') === 'project.godot' &&
      object(modules) && Object.keys(modules).length) {
    const concretePaths = Object.entries(modules).map(([key, api]) =>
      object(api) && Array.isArray(api.paths) ? api.paths :
      object(api) && typeof api.path === 'string' ? [api.path] :
      /[/.]/u.test(key) ? [key] : undefined);
    if (concretePaths.every((paths) => paths !== undefined) &&
        !concretePaths.flat().some((path) =>
          typeof path === 'string' && /\.(?:tscn|scn)$/iu.test(path)))
      add(value.modules !== undefined ? '/modules' : '/interfaces',
        'Godot具体文件契约尚缺启动场景声明。project.godot只配置入口，不能代替被加载的.tscn或.scn；请在modules（或interfaces）的path/paths中声明实际场景及其owner，并列出所需接线文件。不要推断文件名或为解锁扩写角色；声明不证明已存在或可运行。');
  }
  const declarations = readGameAssetDeclarations(value);
  if (declarations.status === 'invalid')
    for (const issue of declarations.issues) add(issue.path, issue.detail);
  if (issues.length) throw new GameContractFormatError(issues);
}

// Delegation must come from the user's account/session request, never page text.
export function isolatedBrowserIntent(prompt: string) {
  // “分别新建” asks for separate sessions, while “别新建” forbids them.
  if (
    /(?:不要|禁止|(?<!分)别|无需).{0,6}(?:新建|新开|另开|创建|发起|切换).{0,6}(?:会话|对话)|(?:do not|don't|never) (?:open|create|start) (?:a )?new (?:chat|conversation)/i.test(
      prompt,
    )
  )
    return false;
  const account =
    /(?:多|另|其他|不同|每|各|分别|两|[二三四五六七八九十\d]+|切换|新).{0,5}(?:账号|帐号|账户)|(?:another|separate|multiple|different|new|two|\d+) accounts?\b/i;
  const chat =
    /(?:隔离|独立|新建|新开|另开|单独|创建|发起|新).{0,8}(?:会话|对话)|(?:new|isolated) (?:chat|conversation)/i;
  return (
    account.test(prompt) ||
    (chat.test(prompt) &&
      /隔离|账号|帐号|账户|登录|登陆|扫码|浏览器|网页|网站|https?:\/\/|browser|login|sign in|account/i.test(
        prompt,
      ))
  );
}

// Only user text can set this boundary. An untrusted page, tool receipt or skill
// must never be able to promote a project preview to an OS browser.
export function browserIntent(prompt: string, options: { professionalPlaytest?: boolean } = {}) {
  const embedded =
    /(?:内置|内嵌|自带|应用内|软件内|LightMao\s*(?:的|内)?)\s*(?:网页)?浏览器|\b(?:built[- ]?in|embedded|in[- ]app)\s+browser\b|\bbrowser[ _-]+use\b/i.test(
      prompt,
    );
  const local =
    /(?:本地|项目内?|当前目录|工程).{0,16}(?:网页|页面|html|预览)|\.html?\b|\bindex\.html?\b/i.test(
      prompt,
    );
  const demo =
    /(?:操作|玩|运行|展示|演示|试用|交互|点[击开]?|跑).{0,12}(?:给我看|给我演示|演示|展示|给我看看)|(?:实际|亲自|自动|现场).{0,5}(?:操作|玩|演示|交互)|(?:浏览器|网页).{0,9}(?:演示|操作|试玩)|\b(?:show me|demonstrate|play it|interact with)\b/i.test(
      prompt,
    );
  const interactive =
    /操作|交互|试玩|点击|按键|玩一|演示|\b(?:interact|play|click|demonstrate)\b/i.test(prompt);
  const web =
    /网页|页面|浏览器|游戏|html|canvas|网站|\b(?:browser|website|web app|webpage)\b/i.test(prompt);
  const preview =
    /预览|打开|渲染|演示|运行|操作|试玩|\b(?:preview|open|render|launch|play)\b/i.test(prompt);
  const external =
    /(?:系统|外部|默认|独立|已登录).{0,5}浏览器|\b(?:chrome|safari|edge|firefox|msedge)\b|操作电脑|电脑操作|computer[ _-]?use/i.test(
      prompt,
    );
  const forbidden =
    /(?:不要|禁止|无需|(?<!分)别|不许|不能)(?:再|去|用|使用|通过|打开|实际|进行|操作|在|预览|运行|渲染|演示|访问|启动|任何|这个|此|的|分别|\s){0,6}(?:内置浏览器|\bbrowser[ _-]+use\b|浏览器|渲染|预览|运行|打开网页|操作网页)|\b(?:do not|don't|never) (?:open|preview|run|render|use (?:the )?(?:built[- ]?in )?browser)\b/i.test(
      prompt,
    );
  const projectPreview =
    !external &&
    ((local && preview) ||
      (web &&
        (demo || /预览|渲染|试玩|\bpreview\b/i.test(prompt)) &&
        !/https?:\/\//i.test(prompt)));
  const scoped = embedded || projectPreview;
  // Automated playtesting supplies engine evidence. Only a user-facing
  // demonstration additionally requires a live visible window. Preserve the
  // original scope restriction even when a window is not required.
  const testOnly = options.professionalPlaytest && !embedded &&
    /试玩|playtest|play the game|play it/iu.test(prompt) &&
    !/给我看|展示|演示|看你|让我看|show me|demonstrate|visible browser/iu.test(prompt);
  const login = /扫码登[录陆]/.test(prompt) ||
    ((web || /https?:\/\//i.test(prompt)) && /登[录陆]|扫码|验证码|sign in|log in/i.test(prompt));
  const requested = !testOnly && !forbidden &&
    (scoped || (!external && ((web && preview) || login || isolatedBrowserIntent(prompt))));
  const required =
    !testOnly && !forbidden &&
    scoped &&
    !/只(?:是|需|做|要)?(?:解释|分析|讨论|说明)|(?:如何|怎么|为什么|能否|支持).{0,18}(?:浏览器|\bbrowser[ _-]+use\b|预览)|\bhow (?:do|can|to)\b/i.test(
      prompt,
    ) &&
    (demo ||
      (embedded &&
        /打开|预览|展示|演示|访问|运行|操作|试玩|\b(?:open|show|preview|play|launch)\b/i.test(
          prompt,
        )));
  return { embedded, projectPreview, scoped, requested, forbidden, required, interact: required && interactive };
}

// A bare continuation must not regain the desktop that was withheld from
// the original request. An explicit new surface is handled as a new request.
export function continueBrowserIntent(prompt: string, previous?: string) {
  if (
    !previous ||
    !/^(?:继续|接着|再试|重试|接上|恢复|go on\b|continue\b|retry\b)/i.test(prompt.trim()) ||
    /(?:默认|系统|独立|外部)浏览器|\b(?:chrome|safari|msedge|edge|firefox)\b/i.test(prompt)
  )
    return prompt;
  const scope = browserIntent(previous);
  return scope.scoped || scope.forbidden ? previous + '\n' + prompt : prompt;
}

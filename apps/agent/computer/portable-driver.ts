// Driver code is constant. All user content, including application names and
// text to fill, travels over stdin as JSON. Neither driver uses global input.
export const linuxDriver = String.raw`
import json,sys,os
import pyatspi as A
q=json.load(sys.stdin)
def reply(**x):
 print(json.dumps(x,ensure_ascii=True))
 sys.exit()
def apps():
 for app in A.Registry.getDesktop(0):
  try:
   pid=app.get_process_id()
   name=app.name or ''
   aliases=[name,open('/proc/%s/comm'%pid).read().strip()]
   if q['app'].casefold() not in [v.casefold() for v in aliases]: continue
   stamp=open('/proc/%s/stat'%pid).read().rsplit(')',1)[1].split()[19]
   for i,w in enumerate(app):
    if not w.getState().contains(A.STATE_SHOWING): continue
    yield dict(id='w-'+str(pid*10000+i),key=str(pid)+':'+stamp+':'+str(getattr(w,'path',None) or (w.name,w.getRole(),i)),title=w.name or ''),w,pid
  except Exception: continue
wins=list(apps())
if q['op']=='list': reply(windows=[v[0] for v in wins])
for info,w,pid in wins:
 if info['key']!=q['key'] or info['id']!=q['id']:continue
 if q['op'] in ['focus','capture']:
  import gi,subprocess,base64
  gi.require_version('Wnck','3.0')
  from gi.repository import Wnck,Gtk
  screen=Wnck.Screen.get_default()
  screen.force_update()
  matches=[x for x in screen.get_windows() if x.get_pid()==pid and x.get_name()==info['title']]
  if len(matches)!=1:reply(error='ambiguous')
  xid=str(matches[0].get_xid())
  if q['op']=='focus':
   subprocess.run(['/usr/bin/wmctrl','-ia',xid],check=True)
   reply(done=True)
  png=subprocess.check_output(['/usr/bin/import','-window',xid,'png:-'])
  reply(png=base64.b64encode(png).decode('ascii'))
 rows=[]
 stack=[(w,[])]
 while stack:
  e,path=stack.pop()
  try:
   role=e.getRoleName()
   if 'password' in role.lower():continue
   name=e.name or ''
   if role in ['text','paragraph','label','entry','static'] and 'Text' in e.get_interfaces():
    name=name or e.queryText().getText(0,-1)
   actions=[]
   if 'Action' in e.get_interfaces():
    action=e.queryAction()
    actions=[action.getName(i).lower() for i in range(action.nActions)]
   invoke=next((i for i,a in enumerate(actions) if a in ['click','press','activate','toggle','select','open']),None)
   ops=(['click'] if invoke!=None else [])+(['fill'] if 'EditableText' in e.get_interfaces() else [])
   if role=='scroll bar' and 'Value' in e.get_interfaces(): ops.append('scroll')
   item=dict(id='.'.join(map(str,path)),name=name,role=role,ops=ops)
   if q['op']=='act' and item==q['item'] and w.name==q['title']:
    if q['action']=='click': ok=action.doAction(invoke)
    elif q['action']=='fill': ok=e.queryEditableText().setTextContents(q['text'])
    elif q['action']=='scroll':
     val=e.queryValue()
     val.currentValue=max(val.minimumValue,min(val.maximumValue,val.currentValue+(1 if q['direction']=='down' else -1)*max(val.minimumIncrement, (val.maximumValue-val.minimumValue)/10)))
     ok=True
    else: reply(error='unsupported')
    reply(done=True) if ok else reply(error='unknown')
   rows.append(item)
   for i in reversed(range(e.childCount)): stack.append((e[i],path+[i]))
  except Exception:
   if q['op']=='act': reply(error='unknown')
 if q['op']=='snapshot':reply(rows=rows,title=info['title'])
reply(error='stale')
`;

export const windowsDriver = String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$q=[Console]::In.ReadToEnd() | ConvertFrom-Json
function Reply($val){[Console]::Write(($val|ConvertTo-Json -Compress -Depth 8));exit}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$ae=[System.Windows.Automation.AutomationElement]
$tree=[System.Windows.Automation.TreeScope]
$cond=[System.Windows.Automation.Condition]::TrueCondition
$list=@()
foreach($win in $ae::RootElement.FindAll($tree::Children,$cond)){
 try{
  $p=Get-Process -Id $win.Current.ProcessId
  if($q.app -notin @($p.ProcessName,$p.MainModule.FileVersionInfo.FileDescription,$p.MainModule.FileVersionInfo.ProductName)){continue}
  $h=$win.Current.NativeWindowHandle
  if(!$h -or $win.Current.IsOffscreen){continue}
  $info=@{id='w-'+([long]$h -band 4294967295);key=([string]$p.Id)+':'+$p.StartTime.Ticks+':'+$h;title=$win.Current.Name}
 } catch {continue}
 $list+=$info
 if($q.op -eq 'list' -or $q.key -ne $info.key -or $q.id -ne $info.id){continue}
 if($q.op -in 'capture','focus'){
  Add-Type -AssemblyName System.Drawing
  Add-Type 'using System;using System.Runtime.InteropServices; public static class NativeWindow{[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);}'
  if($q.op -eq 'focus'){Reply @{done=[NativeWindow]::SetForegroundWindow([IntPtr]$h)}}
  $b=$win.Current.BoundingRectangle
  $image=[Drawing.Bitmap]::new([int]$b.Width,[int]$b.Height)
  $g=[Drawing.Graphics]::FromImage($image)
  $dc=$g.GetHdc()
  try{$ok=[NativeWindow]::PrintWindow([IntPtr]$h,$dc,2)}finally{$g.ReleaseHdc($dc);$g.Dispose()}
  if(!$ok){Reply @{error='unsupported'}}
  $stream=[IO.MemoryStream]::new()
  $image.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
  Reply @{png=[Convert]::ToBase64String($stream.ToArray())}
 }
 $rows=[Collections.Generic.List[object]]::new()
 foreach($e in $win.FindAll($tree::Descendants,$cond)){
  try{
   if($e.Current.IsPassword -or $e.Current.IsOffscreen){continue}
   $ops=@()
   $pattern=$null
   if($e.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){$ops+='click'}
   if($e.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$pattern) -and !$pattern.Current.IsReadOnly){$ops+='fill'}
   if($e.TryGetCurrentPattern([Windows.Automation.ScrollPattern]::Pattern,[ref]$pattern)){$ops+='scroll'}
   $item=@{id=$e.GetRuntimeId() -join '.';role=$e.Current.ControlType.ProgrammaticName;name=$e.Current.Name;ops=$ops}
  }catch{continue}
  if($q.op -eq 'act' -and $q.item.id -ceq $item.id -and $q.item.name -ceq $item.name -and $q.item.role -ceq $item.role -and $q.title -ceq $win.Current.Name -and $q.action -in $ops){
   switch($q.action){
    'click'{$e.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()}
    'fill'{$e.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue([string]$q.text)}
    'scroll'{$amount=if($q.direction -eq 'down'){'LargeIncrement'}else{'LargeDecrement'}
      $e.GetCurrentPattern([Windows.Automation.ScrollPattern]::Pattern).Scroll('NoAmount',$amount)}
   }
   Reply @{done=$true}
  }
  $rows.Add($item)
 }
 if($q.op -eq 'snapshot'){Reply @{rows=$rows.ToArray();title=$info.title}}
}
if($q.op -eq 'list'){Reply @{windows=$list}}
Reply @{error='stale'}
`;

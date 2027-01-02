import { SystemPermissionCheck } from './SystemPermissions';
import { LightMaoCardSettings } from './LightMaoCard';
import { AndroidDownloadSettings, PhoneRemote } from './PhoneRemote';
import { useEffect, useState } from 'react';
import {
  ShieldCheck,
  PackagePlus,
  Monitor,
  Folder,
  ArrowLeft,
  Palette,
  PawPrint,
  Cat,
  SlidersHorizontal,
  Settings2,
  Type,
  ArrowUpRight,
} from 'lucide-react';
import { useWorkspace } from '../context';
import { ProjectDirectoryField } from './ProjectSettings';
import { PageHeading, Status, Toggle } from '../components/UI';
import { PersonalModelSettings } from './PersonalModelSettings';
import { SettingHelp } from './SettingHelp';
import { AccountSecurity, DevicesAndLogins, useAccountSecurity } from './AccountSecurity';
import { AccountSettings, accountSections } from './AccountSettings';
import {
  desktopRuntimeStatus,
  setDesktopBackground,
  hasDesktopBackground,
  type DesktopRuntimeStatus,
  hasBackendSettings,
  hasDesktopPet,
  hasDesktopSkin,
} from '../desktop';
import { BackendConnection } from './BackendConnection';
import { DesktopPetSettings } from './DesktopPetSettings';
import { DesktopSkinSettings } from './DesktopSkinSettings';
import { FontSettings } from './FontSettings';
import { UpdateSettings } from './UpdateSettings';
import { BrowserPreference } from './BrowserPanel';
import { api, ApiError, patch } from '../api';
import { PersonalSettings } from './personal/PersonalSettings';

function AgentPermissions() {
  const w = useWorkspace();
  const [busy, setBusy] = useState(false);
  const permissions = w.cloud.permissions;
  const supported = !!w.cloud.features?.permissionDefaults && !!permissions;
  return (
    <section className="settings-section" aria-label="工具权限">
      <div className="setting-row setting-stack">
        <ShieldCheck size={18} />
        <div>
          <strong>工具权限</strong>
          {supported ? (
            <SettingHelp
              label="工具权限说明"
              text={
                permissions.mode === 'full'
                  ? '项目目录是默认工作位置。可读写当前系统用户有权访问的文件，包括项目外的文件。终端可联网并在本机启动临时服务。\n可自动操作公网网页并向模型发送截图。'
                  : '访问公网、操作网页和发送截图前需确认。'
              }
            />
          ) : (
            <p>当前服务暂不支持</p>
          )}
        </div>
        <button className="text-button" onClick={() => w.setPage('plugins')}>
          管理插件 <ArrowUpRight size={14} />
        </button>
        <select
          className="input"
          aria-label="Agent 权限模式"
          value={permissions?.mode || 'custom'}
          disabled={!supported || busy}
          onChange={(event) => {
            const mode = event.target.value as 'full' | 'custom';
            if (!permissions || mode === permissions.mode) return;
            setBusy(true);
            void w
              .perform(async () => {
                try {
                  await patch('/api/permissions', { mode, revision: permissions.revision });
                } catch (error) {
                  if (error instanceof ApiError && error.status === 409) await w.refresh();
                  throw error;
                }
                await w.refresh();
              }, 'Agent 权限已保存')
              .finally(() => setBusy(false));
          }}
        >
          <option value="full">全部权限</option>
          <option value="custom">按插件配置</option>
        </select>
      </div>
    </section>
  );
}

function SkillAutoInstall() {
  const w = useWorkspace();
  const path = '/local/settings/skill-auto-install';
  const [enabled, setEnabled] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void api<{ enabled: boolean }>(path, { signal: controller.signal })
      .then((value) => setEnabled(value.enabled))
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, []);
  return (
    <section className="settings-section" aria-label="官方技能">
      <div className="setting-row">
        <PackagePlus size={18} />
        <div>
          <strong>允许 Agent 自动安装官方技能</strong>
          {failed ? (
            <p role="alert">无法读取本机设置，请重新打开设置。</p>
          ) : (
            <p>仅在任务需要时从官方市场安装到本机。关闭后仍可手动安装。</p>
          )}
        </div>
        <Toggle
          label="允许 Agent 自动安装官方技能"
          checked={enabled === true}
          disabled={enabled === undefined || busy}
          onChange={() => {
            setBusy(true);
            void w
              .perform(async () => {
                const value = await patch<{ enabled: boolean }>(path, { enabled: !enabled });
                setEnabled(value.enabled);
              }, '官方技能安装设置已保存')
              .finally(() => setBusy(false));
          }}
        />
      </div>
    </section>
  );
}

function DesktopBackground() {
  const w = useWorkspace();
  const [runtime, setRuntime] = useState<DesktopRuntimeStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const load = () =>
      void desktopRuntimeStatus()
        .then((value) => {
          if (active) {
            setRuntime(value);
            setError('');
          }
        })
        .catch(() => {
          if (active) setError('暂时无法读取桌面状态，请重新打开设置');
        });
    load();
    const timer = setInterval(load, 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  return (
    <section className="settings-section" aria-label="后台运行">
      <div className="setting-row">
        <Monitor size={18} />
        <div>
          <strong>关闭窗口后继续运行</strong>
          {error && <p role="alert">{error}</p>}
          {runtime && !runtime.trayAvailable && <p>托盘不可用，关窗将退出</p>}
        </div>
        {runtime && (
          <Status tone={runtime.agentOnline ? 'green' : 'orange'}>
            {runtime.agentOnline ? '本地服务在线' : '本地服务离线'}
          </Status>
        )}
        <Toggle
          label="关闭窗口后继续运行"
          checked={!!runtime?.keepRunning}
          disabled={!runtime?.trayAvailable || busy}
          onChange={() => {
            setBusy(true);
            void w
              .perform(
                async () => setRuntime(await setDesktopBackground(!runtime?.keepRunning)),
                '桌面后台设置已保存',
              )
              .finally(() => setBusy(false));
          }}
        />
      </div>
    </section>
  );
}
const settingsSections = [
  { id: 'general', label: '常规', icon: SlidersHorizontal },
  { id: 'personal', label: '个人助手', icon: Cat },
  ...accountSections,
  { id: 'pet', label: '桌面宠物', icon: PawPrint, available: hasDesktopPet },
  { id: 'skin', label: '界面皮肤', icon: Palette, available: hasDesktopSkin },
] as const;
export type SettingsSection = (typeof settingsSections)[number]['id'];

export function SettingsNavigation({
  section,
  onSelect,
  onBack,
}: {
  section: SettingsSection;
  onSelect: (section: SettingsSection) => void;
  onBack: () => void;
}) {
  return (
    <>
      <div className="settings-return">
        <button type="button" className="nav-item" onClick={onBack}>
          <ArrowLeft size={17} aria-hidden="true" />
          返回应用
        </button>
      </div>
      <nav aria-label="设置分类">
        {settingsSections.map((item) => {
          if ('available' in item && !item.available()) return null;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={active ? 'nav-item active' : 'nav-item'}
              aria-current={active ? 'page' : undefined}
              onClick={() => onSelect(item.id)}
            >
              <item.icon size={17} strokeWidth={1.75} aria-hidden="true" />
              {item.label}
            </button>
          );
        })}
      </nav>
    </>
  );
}

export function Settings({
  section,
  withSidebar,
}: {
  section: SettingsSection;
  withSidebar: boolean;
}) {
  const w = useWorkspace();
  if (section !== 'general') {
    const accountPage = accountSections.find((item) => item.id === section);
    return (
      <div className="page-scroll">
        <div className="page-content settings-page">
          {accountPage && <AccountSettings key={w.cloud.user.id} page={accountPage} />}
          {section === 'pet' && <DesktopPetSettings />}
          {section === 'skin' && <DesktopSkinSettings />}
          {section === 'personal' && <PersonalSettings key={w.cloud.user.id} />}
        </div>
      </div>
    );
  }
  return <GeneralSettings key={w.cloud.user.id} withSidebar={withSidebar} />;
}

function GeneralSettings({ withSidebar }: { withSidebar: boolean }) {
  const w = useWorkspace();
  const security = useAccountSecurity();
  const [phoneActive, setPhoneActive] = useState(false);
  const hasPhone = !!window.lightmaoDesktop?.phone;
  const hasBackground = hasDesktopBackground();
  return (
    <div className="page-scroll">
      <div className="page-content settings-page general-settings">
        {withSidebar ? (
          <div className="general-heading">
            <h1>常规</h1>
            {window.lightmaoDesktop?.updateInfo && <UpdateSettings />}
          </div>
        ) : (
          <>
            <PageHeading
              title="你的工作台，你的方式。"
              description="查看套餐、用量、账号安全与本地运行环境。"
            />
            <AccountSettings key={w.cloud.user.id} />
          </>
        )}
        {!withSidebar && window.lightmaoDesktop?.updateInfo && <UpdateSettings />}
        {!withSidebar && <button className="button" onClick={w.openPersonalSettings}>个人助手设置</button>}
        <AccountSecurity security={security} />
        <section className="settings-group">
          <h2>模型与权限</h2>
          <div className="settings-block">
            <PersonalModelSettings key={w.cloud.user.id} />
            <AgentPermissions />
            <SkillAutoInstall />
            <SystemPermissionCheck />
          </div>
        </section>
        {(hasBackendSettings() || hasPhone || hasBackground || window.lightmaoDesktop?.browserPanel) && (
          <section className="settings-group">
            <h2>设备与运行</h2>
            <div className="settings-block">
              {hasBackendSettings() && <BackendConnection />}
              {hasPhone && <PhoneRemote onActiveChange={setPhoneActive} />}
              <LightMaoCardSettings />
              {window.lightmaoDesktop?.browserPanel && <BrowserPreference />}
              {hasBackground && <DesktopBackground />}
            </div>
          </section>
        )}
        <section className="settings-group">
          <h2>更多设置</h2>
          <div className="settings-block settings-more">
            <DevicesAndLogins security={security} />
            {hasPhone && !phoneActive && <AndroidDownloadSettings />}
            {!hasDesktopSkin() && (
              <details className="settings-disclosure">
                <summary>
                  <Type size={17} />
                  字体
                </summary>
                <FontSettings />
              </details>
            )}
            <details className="settings-disclosure">
              <summary>
                <Settings2 size={17} />
                高级设置
              </summary>
              <section className="settings-section">
                <h2>本地运行环境</h2>
                <div className="setting-row">
                  <Monitor size={22} />
                  <div>
                    <strong>{w.local.runtime.framework}</strong>
                  </div>
                  <Status tone={w.local.runtime.online ? 'green' : 'orange'}>
                    {w.local.runtime.online ? '在线' : '离线'}
                  </Status>
                </div>
                <div className="setting-row">
                  <ShieldCheck size={22} />
                  <div>
                    <strong>{w.local.runtime.sandbox}</strong>
                    {w.local.runtime.isolation?.error && <p>{w.local.runtime.isolation.error}</p>}
                  </div>
                  <Status tone={w.local.runtime.isolation?.available ? 'green' : 'orange'}>
                    {w.local.runtime.isolation?.available
                      ? '隔离自检通过'
                      : w.local.runtime.isolation?.projectFiles
                        ? '仅文件工具'
                        : '隔离不可用'}
                  </Status>
                </div>
              </section>
            </details>
            {w.local.projects.length > 0 && (
              <details className="settings-disclosure">
                <summary>
                  <Folder size={17} />
                  项目目录
                </summary>
                {w.local.projects.map((p) => (
                  <div className="setting-row project-path" key={p.id}>
                    <Folder size={19} />
                    <ProjectDirectoryField project={p} showName />
                  </div>
                ))}
              </details>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

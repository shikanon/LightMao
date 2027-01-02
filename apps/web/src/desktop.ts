import { ApiError, currentAccessToken, currentAuthUser, refreshAccess } from './api';
import { applyAppearance, type DesktopAppearance } from './appearance';
import type {
  ProjectDirectoryGrant,
  McpFileGrant,
  SkillImportPreview,
} from '../../../packages/shared/types';

type Result<T> =
  { ok: true; value: T } | { ok: false; status: number; code?: string; error: string };

export interface ComputerPreviewFrame {
  token: string;
  name: string;
  native: boolean;
  data?: string;
  permissionPending?: boolean;
}

export interface PhoneStatus {
  addresses: string[];
  cardGrant?: boolean;
  cardAssistant?: boolean;
  cardControl?: boolean;
  address?: string;
  code?: string;
  paired?: boolean;
  internet?: boolean;
  online?: boolean;
}
export interface DesktopRuntimeStatus {
  keepRunning: boolean;
  trayAvailable: boolean;
  agentOnline: boolean;
  ownsAgent: boolean;
  resumeAt?: string;
}
export interface VoiceSettings {
  shortcut: boolean;
  mac: boolean;
}
export interface DesktopPetPreferences {
  enabled: boolean;
  reactToActivity: boolean;
  size: 'small' | 'medium' | 'large';
  alwaysOnTop: boolean;
  motion: 'heart' | 'petting' | 'rest';
}
type DesktopPetActivity = 'typing' | 'typing-fast' | 'typing-stop' | 'send' | 'working' | 'idle' | 'complete' | 'confirm' | 'file';
export interface DesktopPetStatus extends DesktopPetPreferences {
  motionStartedAt: number;
}
export type UpdateState = { latest?: string; checkedAt?: number; version?: string } & (
  {phase:'idle'|'check'|'verify'|'install'|'ready'|'installed'} |
  {phase:'hot';version:string} |
  {phase:'failed';message:string} | {phase:'download';percent:number});
export interface DesktopEnvironment {
  kind: 'official' | 'local' | 'custom';
  name: string;
  url: string;
}
export type EnvironmentEdit = { revision: number } & (
  | { action: 'save'; previousUrl?: string; url: string; name: string }
  | { action: 'remove'; previousUrl: string }
);
export interface BackendConnectionStatus {
  environments: DesktopEnvironment[];
  defaultLocalUrl: string;
  url: string;
  configured: boolean;
  revision: number;
  readOnly: boolean;
  managed: boolean;
  packaged: boolean;
  error?: string;
}
export interface BackendProbe {
  url: string;
  service: string;
  protocolVersion: number;
  durationMs: number;
}
export type PrivacyPane = 'accessibility' | 'screen' | 'microphone' | 'files';
type MediaAccess = 'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown';
type IntegrityLevel = 'high' | 'medium' | 'low' | 'untrusted' | 'unknown';
export type SystemPermissions =
  | { platform: 'darwin'; accessibility: MediaAccess; screen: MediaAccess; microphone: MediaAccess }
  | { platform: 'win32'; main: IntegrityLevel; agent: IntegrityLevel; installed: boolean };

declare global {
  interface Window {
    lightmaoDesktop?: {
      version: number;
      forgetLogin?: () => Promise<void>;
      androidPreview?: string;
      card?: (request: import('./features/card-link').CardRequest) => Promise<{control: boolean} | undefined>;
      onCardEvent?: (handler: (event: import('./features/card-link').CardEvent) => void) => () => void;
      phone?: (action: 'start' | 'stop' | 'status' | 'card-grant' | 'card-revoke' | 'assistant-on' | 'assistant-off', host?: string, ticket?: string) => Promise<PhoneStatus>;
      onPhoneAssistantClosed?: (handler: (route:string) => void) => () => void;
      onPhoneCommand?: (handler: (message: unknown) => Promise<unknown>) => () => void;
      target?: string;
      startUpdate?: (input:{target:string;version:string;url:string}) => Promise<void>;
      updateState?: () => Promise<UpdateState>;
      updateInfo?: () => Promise<{ installed: string; current: string; automatic: boolean }>;
      checkForUpdates?: () => Promise<string>;
      prepareUpdate?: () => Promise<void>;
      rendererReady?: (version:string) => void;
      onUpdateProgress?: (callback:(state:UpdateState)=>void) => () => void;
      showWindowMenu?: (label: string, left: number, bottom: number) => Promise<void>;
      onDesktopShortcut?: (
        listener: (action: 'focus-composer' | 'new-session') => void,
      ) => () => void;
      managedEnvironment?: boolean;
      editEnvironment?: (input: EnvironmentEdit) => Promise<Result<{
        selectedUrl: string;
        status: BackendConnectionStatus;
      }>>;
      backendStatus?: () => Promise<Result<BackendConnectionStatus>>;
      probeBackend?: (url: string, localOnly?: boolean) => Promise<Result<BackendProbe>>;
      setBackend?: (input: {
        url: string;
        revision: number;
      }) => Promise<Result<{ changed: boolean; restart: boolean }>>;
      selectSkillDirectory?: (input: {
        token: string;
        replaceId?: string;
      }) => Promise<Result<SkillImportPreview | null>>;
      systemPermissions?: {
        check(): Promise<SystemPermissions>;
        settings(pane: PrivacyPane): Promise<void>;
        locateAndQuit(): Promise<'busy' | 'cancel' | 'quitting'>;
      };
      runtimeStatus?: () => Promise<DesktopRuntimeStatus>;
      skillRecording?: {
        show(paused: boolean): Promise<void>;
        hide(discard?: boolean): Promise<void>;
        narrate(ticket: string): Promise<void>;
        onNarration(
          callback: (value: { type: 'text' | 'error' | 'ready'; text: string }) => void,
        ): () => void;
        onAction(callback: (action: 'pause' | 'resume' | 'stop' | 'mark') => void): () => void;
      };
      previewVideo?: {
        info(url: string): Promise<{ format: string; seconds?: number }>;
        save(input: {
          id: string; url: string; seconds: number; layout: 'wide' | 'tall' | 'square'; audio: boolean;
        }): Promise<string | null>;
        control(id: string, action: 'finish' | 'cancel'): Promise<void>;
        onProgress(callback: (id: string, phase: 'recording' | 'saving') => void): () => void;
      };
      computerPreview?: {
        read(run: string, dismissed?: string): Promise<ComputerPreviewFrame | undefined>;
        focus(run: string, token: string): Promise<boolean>;
        subscribe(callback: (run: string, token?: string) => void): () => void;
      };
      browserPanel?: {
        skillRecording?: boolean;
        command: (op: 'profile-select'|'profile-clear'|'open'|'preview'|'layout'|'close'|'leave'|'reload'|'forward'|'back'
          |'record-start'|'record-pause'|'record-resume'|'record-stop'|'record-discard', token: string, value?: unknown) => Promise<void>;
        subscribe: (callback: (event: BrowserPanelEvent) => void) => () => void;
      };
      openWebUrl?: (url: string) => Promise<void>;
      setBackground?: (enabled: boolean) => Promise<DesktopRuntimeStatus>;
      onFileMenuAction?: (listener: (action: 'settings' | 'pet' | 'logout') => void) => () => void;
      appearance?: () => Promise<DesktopAppearance>;
      setAppearance?: (value: DesktopAppearance) => Promise<DesktopAppearance>;
      voiceSettings?: (change?: { shortcut?: boolean }) => Promise<VoiceSettings>;
      onVoiceSession?: (handler: (mode: 'chat' | 'control') => Promise<{ ticket: string } | { status: number }>) => () => void;
      endVoiceSession?: () => void;
      openVoice?: (mode: 'chat' | 'control') => Promise<void>;
      onVoiceTask?: (listener: (task: import('./features/voice-agent').VoiceTask) => void) => () => void;
      voiceTaskUpdate?: (value: import('./features/voice-agent').VoiceUpdate) => void;
      desktopPetStatus?: () => Promise<DesktopPetStatus>;
      updateDesktopPet?: (change: Partial<DesktopPetPreferences>) => Promise<DesktopPetStatus>;
      signalDesktopPet?: (activity: DesktopPetActivity) => void;
      setCompletionCount?: (count: number) => void;
      onWindowActive?: (listener: (active: boolean) => void) => () => void;
      onDesktopPetChange?: (listener: (status: DesktopPetStatus) => void) => () => void;
      selectMcpFile: (input: {
        token: string;
        projectId: string;
      }) => Promise<Result<McpFileGrant | null>>;
      selectProjectDirectory: (input: {
        token: string;
        access: 'read' | 'write';
        projectId?: string;
        createPath?: string;
      }) => Promise<Result<ProjectDirectoryGrant | null>>;
      revealProjectPath: (input: {
        token: string;
        projectId: string;
        sessionId?: string;
        path?: string;
      }) => Promise<Result<null>>;
      copyProjectPath: (input: {
        token: string;
        projectId: string;
        sessionId: string;
        path: string;
      }) => Promise<Result<null>>;
      previewMarkdown?: (input: {
        token: string;
        projectId: string;
        sessionId?: string;
        path: string;
      }) => Promise<Result<string>>;
      openProjectDocument: (input: {
        token: string;
        projectId: string;
        sessionId?: string;
        path: string;
      }) => Promise<Result<null>>;
    };
  }
}
export const hasDesktopActions = () => window.lightmaoDesktop?.version === 1;
export const hasDesktopBackground = () =>
  typeof window.lightmaoDesktop?.runtimeStatus === 'function';
export const desktopRuntimeStatus = () => window.lightmaoDesktop!.runtimeStatus!();
export const setDesktopBackground = (enabled: boolean) =>
  window.lightmaoDesktop!.setBackground!(enabled);
export const hasDesktopSkin = () =>
  typeof window.lightmaoDesktop?.appearance === 'function' &&
  typeof window.lightmaoDesktop.setAppearance === 'function';
export const desktopAppearance = () => window.lightmaoDesktop!.appearance!();
export async function saveDesktopAppearance(value: DesktopAppearance) {
  const saved = await window.lightmaoDesktop!.setAppearance!(value);
  applyAppearance(saved);
  return saved;
}
export const hasDesktopPet = () => typeof window.lightmaoDesktop?.desktopPetStatus === 'function';
export const desktopPetStatus = () => window.lightmaoDesktop!.desktopPetStatus!();
export const updateDesktopPet = (change: Partial<DesktopPetPreferences>) =>
  window.lightmaoDesktop!.updateDesktopPet!(change);
export const signalDesktopPet = (activity: DesktopPetActivity) => window.lightmaoDesktop?.signalDesktopPet?.(activity);

const recentPetCues = new Set<string>();
export function signalDesktopPetOnce(activity: 'complete' | 'confirm', id: string) {
  const cue = `${activity}:${id}`;
  if (recentPetCues.has(cue)) return;
  recentPetCues.add(cue);
  if (recentPetCues.size > 100) recentPetCues.delete(recentPetCues.values().next().value!);
  signalDesktopPet(activity);
}
export const onDesktopPetChange = (listener: (status: DesktopPetStatus) => void) =>
  window.lightmaoDesktop!.onDesktopPetChange!(listener);
export const hasBackendSettings = () => typeof window.lightmaoDesktop?.backendStatus === 'function';
async function backendResult<T>(work: Promise<Result<T>>) {
  const result = await work;
  if (!result.ok) throw new ApiError(result.error, result.status, result.code);
  return result.value;
}
export const editDesktopEnvironment = (input: EnvironmentEdit) =>
  backendResult(window.lightmaoDesktop!.editEnvironment!(input));
export const desktopBackendStatus = () => backendResult(window.lightmaoDesktop!.backendStatus!());
export const probeDesktopBackend = (url: string, localOnly = false) =>
  backendResult(window.lightmaoDesktop!.probeBackend!(url, localOnly));
export const setDesktopBackend = (url: string, revision: number) =>
  backendResult(window.lightmaoDesktop!.setBackend!({ url, revision }));
async function invoke<T>(work: (token: string) => Promise<Result<T>>) {
  if (!hasDesktopActions()) throw new Error('请在 LightMao 桌面端选择本地项目目录');
  const owner = currentAuthUser();
  let result = await work(currentAccessToken());
  if (!result.ok && result.status === 401 && (await refreshAccess())) {
    if (currentAuthUser() !== owner)
      throw new ApiError('账号已切换，请重新操作', 401, 'ACCOUNT_CHANGED');
    result = await work(currentAccessToken());
  }
  if (currentAuthUser() !== owner)
    throw new ApiError('账号已切换，请重新操作', 401, 'ACCOUNT_CHANGED');
  if (!result.ok) throw new ApiError(result.error, result.status, result.code);
  return result.value;
}
export function selectProjectDirectory(access: 'read' | 'write') {
  return invoke((token) => window.lightmaoDesktop!.selectProjectDirectory({ token, access }));
}
export function authorizeProjectDirectory(projectId: string, access: 'read' | 'write') {
  return invoke((token) =>
    window.lightmaoDesktop!.selectProjectDirectory({ token, access, projectId }),
  );
}
export function confirmProjectDirectory(createPath: string) {
  return invoke((token) =>
    window.lightmaoDesktop!.selectProjectDirectory({ token, access: 'write', createPath }),
  );
}
export function revealProjectPath(projectId: string, path?: string, sessionId?: string) {
  return invoke((token) => window.lightmaoDesktop!.revealProjectPath({ token, projectId, path, sessionId }));
}
export function copyProjectPath(projectId: string, path: string, sessionId: string) {
  return invoke((token) => window.lightmaoDesktop!.copyProjectPath({ token, projectId, path, sessionId }));
}
export function previewMarkdown(projectId: string, path: string, sessionId?: string) {
  return invoke((token) => window.lightmaoDesktop!.previewMarkdown!({ token, projectId, path, sessionId }));
}
export function openProjectDocument(projectId: string, path: string, sessionId?: string) {
  return invoke((token) => window.lightmaoDesktop!.openProjectDocument({ token, projectId, path, sessionId }));
}
export function selectMcpFile(projectId: string) {
  return invoke((token) => window.lightmaoDesktop!.selectMcpFile({ token, projectId }));
}
export const hasNativeSkillImport = () =>
  typeof window.lightmaoDesktop?.selectSkillDirectory === 'function';
export function selectSkillDirectory(replaceId?: string) {
  return invoke((token) => window.lightmaoDesktop!.selectSkillDirectory!({ token, replaceId }));
}

export type BrowserProfile = { id: string; name: string; userAgent: string };
export type PanelTarget = {owner:string; project:string; session:string; run:string; entry?:string};
export type BrowserPanelEvent = {token:string} & (
  | {type:'recording';state:'recording'|'paused'|'stopped';steps:{atMs:number;note:string}[];reason?:string}
  | {type:'activate'; target:PanelTarget}
  | {type:'agent'; target:PanelTarget; address?:string; profile?:BrowserProfile}
  | {type:'closed'}
  | {type:'error';error:string}
  | {type:'link'; address?:string; local?:string}
  | {type:'state';address?:string;local?:string;loading:boolean;back:boolean;forward:boolean}
);

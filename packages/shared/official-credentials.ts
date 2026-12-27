export const credentialLabels = {
  ark: '方舟通用模型',
  decision: '决策与操作',
  image: '图片生成',
  video: '视频生成',
  perception: '视觉与音频理解',
  voice: '豆包语音合成',
  bailian: '桌宠实时语音（阿里云百炼）',
} as const;
export type CredentialKind = keyof typeof credentialLabels;
export type CredentialStatus = {
  kind: CredentialKind;
  revision: number;
  source: 'website' | 'environment' | 'ark' | 'none';
  updatedAt?: string;
};

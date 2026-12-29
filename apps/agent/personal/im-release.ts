// Immutable upstream pins. Feishu SHA-256 comes from @larksuite/cli@1.0.102
// package/checksums.txt. DingTalk pins are the official platform npm dist.integrity
// SHA-512 digests. Only the packaged native executable is used, never npm hooks.
import { imSkills, type ImProvider } from '../../../packages/shared/personal-agent.ts';
export const versions = {
  feishu: imSkills.feishu.connector,
  dingtalk: imSkills.dingtalk.connector,
} as const;
export const integrity: Record<ImProvider, Record<string, string>> = {
  feishu: {
    'darwin-x64': '440860ca07e4fecbe0e236b5b02dd3348156dd8294bf87c8b0b85fbc31fe1382',
    'darwin-arm64': '617b9463383cf9b66ec45f5c9b14c4b5a159481083b7e081cc9e38ce2e5e61e9',
    'linux-x64': '4cc1d7b6b9c24421ee6a4e16341928640e3d007251b55437c0070e4d53b3d28a',
    'linux-arm64': '09a7b2a0d0bb22ba578203ced14b98eadbbb0a92b7940818f39f585319d64e8b',
    'win32-x64': 'd8a1fcc6ab2e6b082c98d63ffaf9fb109575d8bcbf445475af8965de6efe570e',
    'win32-arm64': '55d55a02e0e4797b4c824a67111a54156b962b02923e48f242d214df20e2c5b7',
  },
  dingtalk: {
    'darwin-x64':
      'ld95Kh6TVY4MD8501Q5VPOexinNhLrRZiA24qzP0xB+UA/a8gPJSIdvbvdwSbdGc2OFkBw2/isiWI4igXpnazQ==',
    'darwin-arm64':
      'upFSBwaVVrGf0dX+dq1xHlvsNSBRoEwlgZplayOgkr+sy9hemH7lHfys2m8ZeY8aJmPlAyDmrXSkuqa4Ibx84g==',
    'linux-x64':
      '+HKAHQDqsftfm64Yu9sAAQiiPrw9ElUZ+34RTA3rzWCb+TbEjBnwumLMM4kKNOL5vnJ00fV0fjRd45ngrlkgBg==',
    'linux-arm64':
      'd+HhqiVLyv0osE+fn1+XwmYeDJ4PJuutvCkDOzSjgCOZpOQHAgg6GMb91U4CPEEcf0HTfrXStpeoL9v51Qr2Qw==',
    'win32-x64':
      'nJ2LE+SmL3tLhpeVNp9bz/A/GhM9oLqp6TMlVOJIaNUni8U/O/stdQ1wJ2sE+W//EBBuuZILuyPSehHBBTlPZA==',
    'win32-arm64':
      'CirnZmt/xLwAQYZ63EPY/nu32sGU9VMiMMehNji2BJlPsXPKfaPAOnSa7pEDxFrpCyOKKcEwcSeRT6BipkrlxA==',
  },
};

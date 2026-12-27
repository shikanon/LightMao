const { app } = require('electron');
if (!process.env.LIGHTMAO_QA_PROFILE) throw new Error('An isolated QA profile is required');
app.setPath('userData', process.env.LIGHTMAO_QA_PROFILE);
if (process.argv.includes('--lightmao-qa-hidden')) {
  app.commandLine.appendSwitch('mute-audio');
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited');
}
require('../apps/desktop/main.cjs');

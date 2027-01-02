import { panelBrowsers } from './panel-browser.ts';
import { desktopComputerHost } from './computer/host.ts';
import { serveDesktopRpc, type ParentPort } from './desktop-rpc.ts';
import { startInventory } from './system-inventory.ts';
import { desktopActivitySensor } from './personal/sensor.ts';
import { resolve } from 'node:path';
import { createLocalAgent } from './server.ts';
import { installServiceShutdown } from '../../packages/shared/service-lifecycle.ts';
// Launchers pass only client configuration. Never read the API server's .env here.
const port = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;
const dataDir = process.env.LIGHTMAO_DATA_DIR || resolve('.lightmao');
const globalDir = process.env.LIGHTMAO_GLOBAL_DIR || resolve(dataDir, 'global');
const { app } = await createLocalAgent({
  panelBrowser: port ? panelBrowsers(port) : undefined,
  computerHost: port ? desktopComputerHost(port) : undefined,
  activitySensor: port ? desktopActivitySensor() : undefined,
  dataDir,
  globalDir,
  apiUrl: process.env.LIGHTMAO_API_URL || 'http://127.0.0.1:4318',
  cardControlForTests: !!port && process.env.LIGHTMAO_CARD_TEST_CONTROL === '1',
  seedExampleForTests: process.env.LIGHTMAO_QA_SEED_EXAMPLE === '1',
  godotPath: process.env.LIGHTMAO_GODOT_PATH,
  electronPath: process.env.LIGHTMAO_ELECTRON_PATH,
  ffmpegPath: process.env.LIGHTMAO_FFMPEG_PATH,
});
const stopInventory = startInventory(globalDir);
app.addHook('onClose', async () => stopInventory());
if (port) {
  await app.ready();
  const dispose = serveDesktopRpc(app, port);
  installServiceShutdown(() => {
    dispose();
    return app.close();
  });
} else {
  await app.listen({ port: Number(process.env.AGENT_PORT || 4319), host: '127.0.0.1' });
  console.log(`LightMao Agent: ${app.listeningOrigin}`);
  installServiceShutdown(() => app.close());
}

// Entry of the engine page: wires the AutoAnswerPhone to the main process.
import { ENGINE_API_KEY, type EngineBridge } from "../shared";
import { AutoAnswerPhone } from "./phone";

const bridge = (window as unknown as Record<string, EngineBridge>)[ENGINE_API_KEY];

async function main(): Promise<void> {
  const { config, testTone } = await bridge.init();
  const phone = new AutoAnswerPhone(
    config,
    {
      status: (s) => bridge.status(s),
      log: (level, message) => bridge.log(level, message),
    },
    { testTone },
  );

  bridge.onStop(() => {
    phone.stop().finally(() => bridge.stopped());
  });

  bridge.onResume(() => phone.checkConnection("系統已喚醒"));

  phone.start();
}

main().catch((e) => bridge.log("error", `engine 啟動失敗：${e instanceof Error ? e.message : String(e)}`));

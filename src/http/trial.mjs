// One-session alternative listener for an existing, same-machine client.
// No persistent network settings, startup tasks or other processes are changed.
import { networkInterfaces } from "node:os";
import { isIPv4 } from "node:net";

export function trialConfig(config, address, interfaces = networkInterfaces()) {
  if (config.host !== "127.0.0.1" || config.port !== 8766 ||
      !config.require_pin || config.allow_outside_root || config.work_dir === config.rootDir) {
    throw new Error("Expected the isolated Node configuration and a pinned Google owner.");
  }
  const local = Object.values(interfaces).flat().some(n => n && n.address === address && !n.internal);
  if (!local || !isIPv4(address) || !address.startsWith("192.168.")) {
    throw new Error("The requested LAN address is not assigned to this PC. No listener started.");
  }
  return { ...config, host: address, port: 8765, sameMachineOnly: true };
}

export function sameMachinePeer(peer, address) {
  return peer === address || peer === "127.0.0.1";
}

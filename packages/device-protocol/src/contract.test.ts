import { test } from 'node:test';
import { DEVICE_CONTRACT_CASES, runDeviceContractCase, type StartDevice } from './contract.js';
import { DeviceSimulator } from './simulator.js';

const startSimulator: StartDevice = async ({ url, accessToken }) => {
  const simulator = new DeviceSimulator({ url, accessToken: () => accessToken });
  // the fake Hub decides when to send welcome, so do not wait for it here
  void simulator.connect().catch(() => undefined);
  return {
    stop: () => simulator.close(),
    ring: async () => simulator.ring(),
  };
};

for (const contractCase of DEVICE_CONTRACT_CASES) {
  test(`device simulator contract: ${contractCase.name}`, () =>
    runDeviceContractCase(contractCase, startSimulator));
}

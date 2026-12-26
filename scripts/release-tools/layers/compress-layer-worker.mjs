import { parentPort, workerData } from "node:worker_threads";
import { compressLayer } from "./layer-lib.mjs";

parentPort.postMessage(compressLayer(workerData));

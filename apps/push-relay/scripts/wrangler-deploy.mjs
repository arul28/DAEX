// This upload is part of the push relay's preflight and health-check chain.
import { uploadWorker } from "../../../scripts/ci/worker-upload.mjs";

uploadWorker({ pushRelay: true });

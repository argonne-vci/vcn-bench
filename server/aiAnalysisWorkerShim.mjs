// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Worker thread shim: registers the tsx ESM hook before importing the .ts worker.
// Worker threads don't inherit the parent's --import tsx flag, so we must re-register it here.
import { register } from 'node:module';
import { MessageChannel } from 'node:worker_threads';

const { port2 } = new MessageChannel();
register('tsx', import.meta.url, { data: { port: port2 }, transferList: [port2] });
await import('./aiAnalysisWorker.ts');

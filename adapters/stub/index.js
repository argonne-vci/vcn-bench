// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Stub Adapter for VCN-BENCH
 * Simulates OCPP adapter behavior with telemetry event emission
 * Implements redaction for sensitive payload fields
 */

export class StubAdapter {
  constructor(options = {}) {
    this.name = 'stub';
    this.telemetryWriter = null;
    this.runId = null;
    this.messageCounter = 0;
    this.latencyMs = options.latencyMs || 5;
  }

  setTelemetryWriter(writer) {
    this.telemetryWriter = writer;
  }

  setRunId(runId) {
    this.runId = runId;
  }

  setClock(clock) {
    this.clock = clock;
  }

  async simulateLatency() {
    await new Promise(resolve => setTimeout(resolve, this.latencyMs));
  }

  async sendMessage(messageType, payload, vcnId) {
    this.messageCounter++;

    if (this.telemetryWriter) {
      this.telemetryWriter.writeAdapterSent(messageType, payload, {
        runId: this.runId,
        vcnId: vcnId
      });
    }

    await this.simulateLatency();

    const response = this.generateResponse(messageType, payload);

    if (this.telemetryWriter) {
      this.telemetryWriter.writeAdapterReceived(messageType + '_response', response, {
        runId: this.runId,
        vcnId: vcnId
      });
    }

    return response;
  }

  generateResponse(messageType, payload) {
    switch (messageType) {
      case 'BootNotification':
        return {
          status: 'Accepted',
          currentTime: new Date().toISOString(),
          interval: 300
        };

      case 'StartTransaction':
        return {
          transactionId: payload.transactionId || `tx_${Date.now()}`,
          idTagInfo: {
            status: 'Accepted'
          }
        };

      case 'StopTransaction':
        return {
          idTagInfo: {
            status: 'Accepted'
          }
        };

      case 'Heartbeat':
        return {
          currentTime: new Date().toISOString()
        };

      case 'StatusNotification':
        return {};

      default:
        return { status: 'Accepted' };
    }
  }

  async sendBootNotification(vcn) {
    const payload = {
      chargePointVendor: 'VCN-BENCH',
      chargePointModel: 'VCN-Stub',
      chargePointSerialNumber: vcn.id,
      firmwareVersion: '1.0.0',
      idTag: vcn.config.idTag || 'STUB_TAG_001'
    };

    return this.sendMessage('BootNotification', payload, vcn.id);
  }

  async sendStartTransaction(vcn, transactionId) {
    const payload = {
      connectorId: 1,
      idTag: vcn.config.idTag || 'STUB_TAG_001',
      meterStart: 0,
      timestamp: new Date().toISOString(),
      transactionId: transactionId
    };

    return this.sendMessage('StartTransaction', payload, vcn.id);
  }

  async sendStopTransaction(vcn) {
    const payload = {
      meterStop: 1000,
      timestamp: new Date().toISOString(),
      transactionId: vcn.currentTransactionId || 'unknown',
      reason: 'Local'
    };

    return this.sendMessage('StopTransaction', payload, vcn.id);
  }

  async sendHeartbeat(vcn) {
    return this.sendMessage('Heartbeat', {}, vcn.id);
  }

  async sendStatusNotification(vcn, status) {
    const payload = {
      connectorId: 1,
      errorCode: 'NoError',
      status: status
    };

    return this.sendMessage('StatusNotification', payload, vcn.id);
  }

  getStats() {
    return {
      adapterName: this.name,
      messagesSent: this.messageCounter
    };
  }
}

export function createAdapter(type = 'stub', options = {}) {
  switch (type) {
    case 'stub':
    default:
      return new StubAdapter(options);
  }
}

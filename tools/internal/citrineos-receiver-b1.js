// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0
//
// B1 PATCH (Phase 20): per-station AMQP consumer channels.
// Each call to subscribe() creates a dedicated amqplib Channel for that
// station's queue and sets channel.prefetch(1). This prevents all 1000 VCNs'
// messages from sharing a single channel consumer, eliminating the head-of-line
// blocking that caused the nack-requeue cascade at scale.
// Admin operations (assertExchange, assertQueue, bindQueue, deleteQueue,
// unbindQueue) continue to use the shared _channel — only consume() uses
// the per-station channel stored in _stationChannels.
//
// B1-EXTEND PATCH (Phase 20): AMQP connection pool.
// amqplib serializes Channel.Open RPCs over a single TCP connection at ~2/sec.
// At 1000 VCNs that's ~8 min just to open per-station consumer channels.
// _connectionPool holds POOL_SIZE parallel AMQP connections; subscribe() picks
// one via round-robin (_poolIndex) so Channel.Open RPCs spread across all TCP
// connections and run ~POOL_SIZE× faster (~25s at 1000 VCNs with 20 connections).
import { AbstractMessageHandler, CacheNamespace, CircuitBreaker, Message, RetryMessageError, } from '@citrineos/base';
import * as amqplib from 'amqplib';
import { Logger } from 'tslog';
import { MemoryCache } from '../../index.js';
/**
 * Implementation of a {@link IMessageHandler} using RabbitMQ as the underlying transport.
 */
export class RabbitMqReceiver extends AbstractMessageHandler {
    /**
     * Constants
     */
    static QUEUE_PREFIX = 'rabbit_queue_';
    static CACHE_PREFIX = 'rabbit_subscription_';
    static RECONNECT_DELAY = 5000;
    // B1-EXTEND: pool of parallel AMQP connections for channel creation
    static POOL_SIZE = 20;
    /**
     * Fields
     */
    _cache;
    _connection;
    _channel;
    // B1: per-station consumer channels — identifier → amqplib.Channel
    _stationChannels = new Map();
    // B1-EXTEND: connection pool for parallel Channel.Open RPCs
    _connectionPool = [];
    _poolIndex = 0;
    _abortReconnectController;
    _circuitBreaker;
    _reconnectInterval;
    constructor(config, logger, module, cache, circuitBreaker) {
        super(config, logger, module);
        this._cache = cache || new MemoryCache();
        this._circuitBreaker = circuitBreaker ?? new CircuitBreaker();
        this._circuitBreaker.onStateChange(this._onCircuitBreakerStateChange.bind(this));
    }
    async initConnection() {
        if (this._circuitBreaker.state === 'CLOSED') {
            throw new Error('Circuit breaker is CLOSED. Cannot initialize RabbitMQ connection.');
        }
        this._abortReconnectController = new AbortController();
        this._channel = await this._connectWithRetry(this._abortReconnectController.signal);
    }
    /**
     * Methods
     */
    /**
     * Binds queue to an exchange given identifier and optional actions and filter.
     * Note: Due to the nature of AMQP 0-9-1 model, if you need to filter for the identifier, you **MUST** provide it in the filter object.
     *
     * @param {string} identifier - The identifier of the channel to subscribe to.
     * @param {CallAction[]} actions - Optional. An array of actions to filter the messages.
     * @param {{ [k: string]: string; }} filter - Optional. An object representing the filter to apply on the messages.
     * @return {Promise<boolean>} A promise that resolves to true if the subscription is successful, false otherwise.
     */
    async subscribe(identifier, actions, filter) {
        // If actions are a defined but empty list, it is likely a module
        // with no available actions and should not have a queue.
        //
        // If actions are undefined, it is likely a charger,
        // which is "allowed" not to have actions.
        if (actions && actions.length === 0) {
            this._logger.debug(`Skipping queue binding for module ${identifier} as there are no available actions.`);
            return true;
        }
        const exchange = this._config.util.messageBroker.amqp?.exchange;
        const queueName = `${RabbitMqReceiver.QUEUE_PREFIX}${identifier}`;
        // Ensure that filter includes the x-match header set to all
        filter = filter
            ? {
                'x-match': 'all',
                ...filter,
            }
            : { 'x-match': 'all' };
        if (!this._channel) {
            throw new Error('RabbitMQ is down: cannot subscribe.');
        }
        const channel = this._channel;
        // Assert exchange and queue (admin ops — shared channel is fine)
        await channel.assertExchange(exchange, 'headers', { durable: false });
        await channel.assertQueue(queueName, {
            durable: false,
            autoDelete: true,
            exclusive: false,
        });
        // Bind queue based on provided actions and filters
        if (actions && actions.length > 0) {
            for (const action of actions) {
                this._logger.debug(`Bind ${queueName} on ${exchange} for ${action} with filter ${JSON.stringify(filter)}.`);
                await channel.bindQueue(queueName, exchange, '', { action, ...filter });
                this._logger.info(`Queue ${queueName} bound to exchange ${exchange} for action ${action} with filter ${JSON.stringify(filter)}.`);
            }
        }
        else {
            this._logger.debug(`Bind ${queueName} on ${exchange} with filter ${JSON.stringify(filter)}.`);
            await channel.bindQueue(queueName, exchange, '', filter);
            this._logger.info(`Queue ${queueName} bound to exchange ${exchange} with filter ${JSON.stringify(filter)}.`);
        }
        // B1-EXTEND: pick a connection from the pool via round-robin so that
        // Channel.Open RPCs for different stations go over different TCP connections
        // and are not serialized by a single connection's command pipeline.
        // Fall back to _connection if the pool is empty (e.g. during reconnect).
        const poolConn = this._connectionPool.length > 0
            ? this._connectionPool[this._poolIndex % this._connectionPool.length]
            : this._connection;
        this._poolIndex++;
        if (!poolConn) {
            throw new Error('RabbitMQ is down: no connection for per-station channel.');
        }
        const stationChannel = await poolConn.createChannel();
        stationChannel.on('error', (err) => {
            this._logger.error(`AMQP station channel error for ${identifier}:`, err);
        });
        await stationChannel.prefetch(1);
        this._stationChannels.set(identifier, stationChannel);
        // Start consuming on the per-station channel
        await stationChannel.consume(queueName, (msg) => this._onMessage(msg, stationChannel));
        // Define cache key
        const cacheKey = `${RabbitMqReceiver.CACHE_PREFIX}${identifier}`;
        // Retrieve cached queue names
        const cachedQueues = await this._cache
            .get(cacheKey, CacheNamespace.Other, () => Array)
            .then((value) => {
            if (value) {
                value.push(queueName);
                return value;
            }
            return new Array(queueName);
        });
        // Add queue name to cache
        await this._cache.set(cacheKey, JSON.stringify(cachedQueues), CacheNamespace.Other);
        return true;
    }
    unsubscribe(identifier) {
        const cacheKey = `${RabbitMqReceiver.CACHE_PREFIX}${identifier}`;
        return this._cache
            .get(cacheKey, CacheNamespace.Other, () => Array)
            .then(async (queues) => {
            if (queues) {
                if (!this._channel) {
                    throw new Error('RabbitMQ is down: cannot unsubscribe.');
                }
                const channel = this._channel;
                this._channel = channel;
                for (const queue of queues) {
                    await channel.unbindQueue(queue, this._config.util.messageBroker.amqp?.exchange || '', '');
                    const messageCount = await this._channel?.deleteQueue(queue);
                    this._logger.info(`Queue ${identifier} deleted with ${messageCount?.messageCount} messages remaining.`);
                }
                // B1: close and remove the per-station channel
                const stationChannel = this._stationChannels.get(identifier);
                if (stationChannel) {
                    try { await stationChannel.close(); } catch { /* ignore — may already be closed */ }
                    this._stationChannels.delete(identifier);
                }
                // Remove the cache entry after successfully deleting all queues
                await this._cache.remove(cacheKey, CacheNamespace.Other);
                return true;
            }
            else {
                this._logger.warn(`Failed to delete queue for ${identifier}, queue name not found in cache.`);
                return false;
            }
        });
    }
    shutdown() {
        this._abortReconnectController?.abort();
        // B1-EXTEND: close pool connections on shutdown
        const pool = this._connectionPool;
        this._connectionPool = [];
        this._poolIndex = 0;
        for (const conn of pool) {
            try { conn.close(); } catch { /* ignore */ }
        }
        return Promise.resolve();
    }
    /**
     * Protected Methods
     */
    /**
     * Connect to RabbitMQ with retry logic.
     * This method will keep trying to connect until successful, unless aborted.
     *
     * @param {AbortSignal} [abortSignal] - Optional abort signal to stop retrying.
     * @return {Promise<amqplib.Channel>} A promise that resolves to the AMQP channel.
     */
    async _connectWithRetry(abortSignal) {
        const url = this._config.util.messageBroker.amqp?.url;
        if (!url) {
            throw new Error('RabbitMQ URL is not configured');
        }
        while (true) {
            if (abortSignal?.aborted) {
                this._logger.warn('RabbitMQ reconnect aborted by signal.');
                throw new Error('RabbitMQ reconnect aborted');
            }
            if (this._circuitBreaker.state === 'CLOSED') {
                throw new Error('Circuit breaker is CLOSED. Cannot connect to RabbitMQ.');
            }
            try {
                const connection = await amqplib.connect(url);
                this._connection = connection;
                const channel = await connection.createChannel();
                channel.on('error', (err) => {
                    this._logger.error('AMQP channel error', err);
                });
                this._setupConnectionListeners();
                // B1-EXTEND: build parallel connection pool for channel creation.
                // Open POOL_SIZE-1 additional connections in parallel so that
                // subscribe() can spread Channel.Open RPCs across all of them.
                const poolSize = RabbitMqReceiver.POOL_SIZE - 1;
                this._logger.info(`Opening ${poolSize} additional AMQP connections for channel pool...`);
                const poolConns = await Promise.all(
                    Array.from({ length: poolSize }, () => amqplib.connect(url))
                );
                this._connectionPool = [connection, ...poolConns];
                this._poolIndex = 0;
                this._logger.info(`AMQP connection pool ready: ${this._connectionPool.length} connections.`);
                this._circuitBreaker.triggerSuccess();
                return channel;
            }
            catch (err) {
                this._logger.error('RabbitMQ connect failed, triggering circuit breaker failure', err);
                this._circuitBreaker.triggerFailure(err?.message);
                // Wait for circuit breaker to allow retry (exponential backoff handled by circuit breaker)
                await new Promise((res) => setTimeout(res, 1000));
            }
        }
    }
    _startReconnectInterval() {
        if (this._reconnectInterval) {
            clearInterval(this._reconnectInterval);
        }
        const delay = (this._config.maxReconnectDelay || 30) * 1000;
        this._logger.warn(`Starting continuous reconnect attempts every ${delay / 1000} seconds while circuit breaker is CLOSED.`);
        this._reconnectInterval = setInterval(() => {
            this._logger.info('Attempting RabbitMQ reconnect due to circuit breaker CLOSED...');
            this._connectWithRetry()
                .then((channel) => {
                this._logger.info('RabbitMQ reconnect attempt succeeded.');
                this._channel = channel;
                this._circuitBreaker.triggerSuccess();
            })
                .catch((err) => {
                this._logger.error('RabbitMQ reconnect attempt failed.', err);
            });
        }, delay);
    }
    _onCircuitBreakerStateChange(state, reason) {
        this._logger.info(`[CircuitBreaker] State changed to ${state}${reason ? `: ${reason}` : ''}`);
        switch (state) {
            case 'CLOSED': {
                this._logger.error('Circuit breaker CLOSED: shutting down RabbitMQ receiver. Reason:', reason);
                void this.shutdown();
                if (this._reconnectInterval) {
                    this._logger.info('Clearing reconnect interval as circuit breaker is now CLOSED.');
                    clearInterval(this._reconnectInterval);
                    this._reconnectInterval = undefined;
                }
                break;
            }
            case 'OPEN': {
                this._logger.info('Circuit breaker is OPEN. Will attempt to (re)initialize RabbitMQ connection.');
                if (this._reconnectInterval) {
                    this._logger.info('Clearing reconnect interval as circuit breaker is now OPEN.');
                    clearInterval(this._reconnectInterval);
                    this._reconnectInterval = undefined;
                }
                this._connectWithRetry()
                    .then((channel) => {
                    this._logger.info('RabbitMQ connection (re)initialized.');
                    this._channel = channel;
                    this._circuitBreaker.triggerSuccess();
                })
                    .catch((err) => {
                    this._logger.error('RabbitMQ (re)init failed.', err);
                });
                break;
            }
            case 'FAILING': {
                this._logger.warn('Circuit breaker is FAILING. RabbitMQ receiver will not receive messages until recovery. Reason:', reason);
                this._logger.info('Attempting to start reconnect interval after circuit breaker FAILING.');
                this._startReconnectInterval();
                break;
            }
            default:
                this._logger.warn('Unknown circuit breaker state:', state);
                break;
        }
    }
    /**
     * Setup listeners for connection and channel events.
     * This will handle disconnections and errors.
     * Ensures listeners are not attached multiple times to the same connection.
     */
    _setupConnectionListeners() {
        if (this._connection) {
            // Only attach listeners if not already attached to this connection
            if (this._connection._listenersAttached)
                return;
            this._connection.removeAllListeners('close');
            this._connection.removeAllListeners('error');
            this._connection.on('close', () => this._handleDisconnect());
            this._connection.on('error', () => this._handleDisconnect());
            this._connection._listenersAttached = true;
        }
    }
    /**
     * Handle RabbitMQ disconnection.
     * This method will attempt to reconnect to RabbitMQ when the connection is lost.
     * Debounces concurrent reconnects.
     */
    async _handleDisconnect() {
        this._logger.warn('RabbitMQ connection lost. Triggering circuit breaker failure.');
        this._connection = undefined;
        this._channel = undefined;
        // B1: clear all per-station channels on disconnect
        this._stationChannels.clear();
        // B1-EXTEND: close and clear the connection pool
        const pool = this._connectionPool;
        this._connectionPool = [];
        this._poolIndex = 0;
        for (const conn of pool) {
            try { await conn.close(); } catch { /* ignore — already closed */ }
        }
        this._circuitBreaker.triggerFailure('RabbitMQ connection lost');
        if (this._circuitBreaker.state === 'CLOSED') {
            this._startReconnectInterval();
        }
    }
    /**
     * Underlying RabbitMQ message handler.
     *
     * @param message The AMQPMessage to process
     * @param channel
     */
    async _onMessage(message, channel) {
        if (message) {
            try {
                this._logger.debug('_onMessage:Received message:', message.properties, message.content.toString());
                const messageData = JSON.parse(message.content.toString());
                // Create Message instance with generic payload (no type transformation needed)
                const parsed = new Message(messageData.origin || messageData._origin, messageData.eventGroup || messageData._eventGroup, messageData.action || messageData._action, messageData.state || messageData._state, messageData.context || messageData._context, messageData.payload || messageData._payload, // Keep payload as generic object
                messageData.protocol || messageData._protocol);
                await this.handle(parsed, message.properties);
            }
            catch (error) {
                if (error instanceof RetryMessageError) {
                    this._logger.warn('Retrying message: ', error.message);
                    // B1-EXTEND: back off 200ms before nack so the in-flight OCPP call
                    // has time to complete. Without this, prefetch(1) + immediate nack
                    // creates a tight spin loop (~1ms redelivery) that never clears the lock.
                    await new Promise((res) => setTimeout(res, 200));
                    // Channel may have closed during the 200ms wait (run teardown races
                    // against the delayed nack). Guard to prevent unhandled promise rejection
                    // → process crash (IllegalOperationError: Channel closed).
                    try { channel.nack(message); } catch { /* channel closed — message already dropped */ }
                    return;
                }
                else {
                    this._logger.error('Error while processing message:', error, message);
                }
            }
            channel.ack(message);
        }
    }
}
//# sourceMappingURL=receiver.js.map

const { Queue, Worker } = require("bullmq");
const { redis } = require("../../infrastructure/redis/redis-client");

const observedQueues = new Map();

function createQueue(name) {
  const queue = new Queue(name, {
    connection: redis,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 60000,
      },
      removeOnComplete: 1000,
      removeOnFail: 1000,
    },
  });
  observedQueues.set(name, queue);
  return queue;
}

function createWorker(name, processor, options = {}) {
  return new Worker(name, processor, {
    connection: redis,
    ...options,
  });
}

module.exports = { createQueue, createWorker, observedQueues };

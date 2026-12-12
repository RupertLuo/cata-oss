import { monitorEventLoopDelay, performance } from "node:perf_hooks";

export const PERFORMANCE_PROCESS_MARKER = "CATALYST_PERFORMANCE_PROCESS_V1=";

const cpuBefore = process.cpuUsage();
const resourceBefore = process.resourceUsage();
const utilizationBefore = performance.eventLoopUtilization();
const delay = monitorEventLoopDelay({ resolution: 20 });
delay.enable();

export function emitPerformanceProcessMetrics(role: string): void {
  delay.disable();
  const cpu = process.cpuUsage(cpuBefore);
  const resource = process.resourceUsage();
  const memory = process.memoryUsage();
  const utilization = performance.eventLoopUtilization(utilizationBefore);
  console.log(`${PERFORMANCE_PROCESS_MARKER}${JSON.stringify({
    role,
    cpu: {
      userMicroseconds: cpu.user,
      systemMicroseconds: cpu.system,
    },
    memory: {
      rssBytes: memory.rss,
      heapTotalBytes: memory.heapTotal,
      heapUsedBytes: memory.heapUsed,
    },
    eventLoop: {
      utilization: utilization.utilization,
      delayMeanNanoseconds: Number.isFinite(delay.mean) ? delay.mean : null,
      delayMaxNanoseconds: Number.isFinite(delay.max) ? delay.max : null,
    },
    io: {
      filesystemReads: resource.fsRead - resourceBefore.fsRead,
      filesystemWrites: resource.fsWrite - resourceBefore.fsWrite,
    },
  })}`);
}

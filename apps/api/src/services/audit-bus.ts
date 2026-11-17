/**
 * 审计事件的单例出口。
 *
 * 为什么用单例而不是把 AuditService 注入到每个服务的构造函数：
 * 事件发射点是**分散**的（创建、完成、取件、撤回、举报处置各在不同服务里），
 * 而三处服务（transfer / relay / admin）各自的构造签名已经被调用了十几处。
 * 逐一加参数会让「这条路有没有审计」变成一个需要看构造函数才知道的问题。
 *
 * 用单例的代价是「隐式依赖」，这个代价在这里是可接受的：
 * 审计是**旁路**行为，不是业务依赖——它失败也不该影响任何业务结果。
 * 真正的业务依赖（仓储、存储）仍然显式注入。
 */
import { logger } from '../lib/logger.js';
import type { Repos } from '../repositories/types.js';
import { AuditService } from './audit.service.js';

let cached: AuditService | null = null;

/** 绑定仓储（应用启动时调用一次；测试可重复调用以重置） */
export function initAudit(repos: Repos): AuditService {
  cached = new AuditService(repos);
  return cached;
}

export function getAudit(): AuditService {
  if (!cached) {
    /*
     * 未初始化时抛错，而不是静默返回一个空实现。
     *
     * 静默空实现是最危险的一种降级：审计「看起来在工作」，
     * 而实际上一条都没发出去。真出合规事件时才会发现。
     * 这里宁可让调用点在日志里留下一条明确的错误（emit 会把异常吞掉并记日志），
     * 也不能假装成功。
     */
    throw new Error('审计服务未初始化：应用启动时应调用 initAudit(repos)');
  }
  return cached;
}

export function resetAudit() {
  cached = null;
}

/**
 * 发射一个审计事件（尽力而为）。
 *
 * 这是业务代码唯一该用的入口：它保证「无论审计出什么问题，
 * 业务都不会因此失败」——包括 initAudit 忘了调的编程错误。
 */
export async function emitAudit(
  type: Parameters<AuditService['emit']>[0],
  payload: Record<string, unknown>,
): Promise<void> {
  let service: AuditService;
  try {
    service = getAudit();
  } catch (err) {
    logger.error('audit unavailable', {
      type,
      reason: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  await service.emit(type, payload);
}

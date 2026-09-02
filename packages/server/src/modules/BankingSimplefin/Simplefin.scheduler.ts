import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ClsService } from 'nestjs-cls';
import { TenantModel } from '../System/models/TenantModel';
import { SystemUser } from '../System/models/SystemUser';
import { UserTenant } from '../System/models/UserTenant.model';
import { SimplefinService } from './Simplefin.service';
import { SimplefinError } from './SimplefinClient';

@Injectable()
export class SimplefinScheduler {
  private readonly logger = new Logger(SimplefinScheduler.name);
  private running = false;
  constructor(
    private readonly cls: ClsService,
    private readonly service: SimplefinService,
    @Inject(TenantModel.name) private readonly tenants: typeof TenantModel,
    @Inject(SystemUser.name) private readonly users: typeof SystemUser,
    @Inject(UserTenant.name) private readonly memberships: typeof UserTenant,
  ) {}

  @Cron('17 * * * *')
  async run() {
    if (this.running) return;
    this.running = true;
    try {
      const tenants = await this.tenants
        .query()
        .whereNotNull('initializedAt')
        .whereNotNull('seededAt')
        .where({ isInactive: false, isDeleting: false })
        .whereNull('upgradeJobId');
      for (const tenant of tenants) {
        try {
          const user = await this.users
            .query()
            .whereIn(
              'id',
              this.memberships
                .query()
                .select('userId')
                .where({ tenantId: tenant.id }),
            )
            .modify('active')
            .first();
          if (!user) continue;
          await this.cls.run(async () => {
            this.cls.set('organizationId', tenant.organizationId);
            this.cls.set('userId', user.id);
            await this.cls.resolveProxyProviders();
            await this.service.engine().sync(true);
          });
        } catch (error) {
          if (
            error instanceof SimplefinError &&
            ['not_connected', 'paused', 'busy', 'cooldown'].includes(error.code)
          )
            continue;
          // Identifiers and fixed codes only; no provider responses or credentials.
          this.logger.warn(
            `SimpleFIN tenant ${tenant.id}: ${error instanceof SimplefinError ? error.code : 'sync_failed'}`,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }
}

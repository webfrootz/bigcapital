import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { TenantUser } from '../Tenancy/TenancyModels/models/TenantUser.model';
import { TenantModelProxy } from '../System/models/TenantBaseModel';
import { getAbilityForRole } from '../Roles/TenantAbilities';

/** Resolve permissions in the current organization, without a cross-tenant cache. */
@Injectable()
export class BankFeedAuthorizationGuard implements CanActivate {
  constructor(
    private readonly cls: ClsService,
    @Inject(TenantUser.name)
    private readonly users: TenantModelProxy<typeof TenantUser>,
  ) {}

  async canActivate(context: ExecutionContext) {
    const user = await this.users()
      .query()
      .findOne({ systemUserId: this.cls.get('userId') })
      .withGraphFetched('role.permissions');
    if (!user?.role) return false;
    context.switchToHttp().getRequest().ability = getAbilityForRole(user.role);
    return true;
  }
}

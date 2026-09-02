import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { BankFeedAuthorizationGuard } from './BankFeedAuthorization.guard';
import { PermissionGuard } from '../Roles/Permission.guard';
import { RequirePermission } from '../Roles/RequirePermission.decorator';
import { AccountAction } from '../Accounts/Accounts.types';
import { AbilitySubject } from '../Roles/Roles.types';
import { SimplefinService } from './Simplefin.service';

@Controller('banking/simplefin')
@ApiTags('Banking SimpleFIN')
@UseGuards(BankFeedAuthorizationGuard, PermissionGuard)
@RequirePermission(AccountAction.EDIT, AbilitySubject.Account)
export class SimplefinController {
  constructor(private readonly service: SimplefinService) {}

  @Get()
  status() {
    return this.service.command((engine) => engine.status());
  }

  @Post('connect')
  connect(@Body() body: { token?: unknown }) {
    if (typeof body?.token !== 'string' || body.token.length > 8192) {
      throw new BadRequestException('Use a setup token from SimpleFIN Bridge.');
    }
    return this.service.command((engine) =>
      engine.connect(body.token as string),
    );
  }

  @Post('map')
  map(
    @Body()
    body: {
      externalKey?: unknown;
      accountId?: unknown;
      importFrom?: unknown;
    },
  ) {
    if (
      typeof body?.externalKey !== 'string' ||
      !/^[a-f0-9]{64}$/.test(body.externalKey) ||
      !Number.isInteger(body.accountId) ||
      Number(body.accountId) <= 0 ||
      (body.importFrom !== undefined &&
        (typeof body.importFrom !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}$/.test(body.importFrom)))
    ) {
      throw new BadRequestException(
        'Choose a bank account and valid import start date.',
      );
    }
    return this.service.command((engine) =>
      engine.mapAccount(
        body.externalKey as string,
        body.accountId as number,
        body.importFrom as string,
      ),
    );
  }

  @Post('sync')
  sync() {
    return this.service.command((engine) => engine.sync());
  }

  @Post('pause')
  pause() {
    return this.service.command((engine) => engine.pause(true));
  }

  @Post('resume')
  resume() {
    return this.service.command((engine) => engine.pause(false));
  }

  @Delete()
  disconnect() {
    return this.service.command((engine) => engine.disconnect());
  }
}

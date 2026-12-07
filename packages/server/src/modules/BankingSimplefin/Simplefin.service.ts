import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Knex } from 'knex';
import { ClsService } from 'nestjs-cls';
import { TENANCY_DB_CONNECTION } from '../Tenancy/TenancyDB/TenancyDB.constants';
import { CreateUncategorizedTransactionService } from '../BankingCategorize/commands/CreateUncategorizedTransaction.service';
import { RecognizeTranasctionsService } from '../BankingTranasctionsRegonize/commands/RecognizeTranasctions.service';
import { SimplefinClient, SimplefinError } from './SimplefinClient';
import { SimplefinCredentials } from './SimplefinCredentials';
import { SimplefinSync } from './SimplefinSync';

@Injectable()
export class SimplefinService {
  constructor(
    @Inject(TENANCY_DB_CONNECTION) private readonly tenantDb: () => Knex,
    private readonly cls: ClsService,
    private readonly config: ConfigService,
    private readonly creator: CreateUncategorizedTransactionService,
    private readonly recognize: RecognizeTranasctionsService,
  ) {}

  engine() {
    const organizationId = this.cls.get('organizationId');
    if (!organizationId)
      throw new BadRequestException('Organization is required.');
    return new SimplefinSync(
      this.tenantDb(),
      organizationId,
      new SimplefinClient(),
      new SimplefinCredentials(
        this.config.get<string>('SIMPLEFIN_ENCRYPTION_KEY'),
      ),
      (dto, trx) => this.creator.create(dto, trx),
      () => new Date(),
      (batch, trx) =>
        this.recognize.recognizeTransactions(undefined, { batch }, trx),
    );
  }

  async command<T>(run: (engine: SimplefinSync) => Promise<T>) {
    try {
      return await run(this.engine());
    } catch (error) {
      // Keep framework exception logging from serializing an HTTP client or secret.
      const safe =
        error instanceof SimplefinError
          ? error
          : new SimplefinError('sync_failed');
      throw new BadRequestException({ code: safe.code, message: safe.message });
    }
  }

  accountAction(
    id: number,
    action: 'pause' | 'resume' | 'disconnect' | 'refresh',
  ) {
    return this.command((engine) => engine.accountAction(id, action));
  }
}

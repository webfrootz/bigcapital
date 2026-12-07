import { Module } from '@nestjs/common';
import { BankingCategorizeModule } from '../BankingCategorize/BankingCategorize.module';
import { BankingTransactionsRegonizeModule } from '../BankingTranasctionsRegonize/BankingTransactionsRegonize.module';
import { SimplefinController } from './Simplefin.controller';
import { SimplefinService } from './Simplefin.service';
import { SimplefinScheduler } from './Simplefin.scheduler';

@Module({
  imports: [BankingCategorizeModule, BankingTransactionsRegonizeModule],
  providers: [SimplefinService, SimplefinScheduler],
  controllers: [SimplefinController],
  exports: [SimplefinService],
})
export class BankingSimplefinModule {}

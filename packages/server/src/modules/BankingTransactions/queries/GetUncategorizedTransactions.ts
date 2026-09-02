import { Inject, Injectable } from '@nestjs/common';
import { TransformerInjectable } from '@/modules/Transformer/TransformerInjectable.service';
import { UncategorizedBankTransaction } from '../models/UncategorizedBankTransaction';
import { UncategorizedTransactionTransformer } from '../../BankingCategorize/commands/UncategorizedTransaction.transformer';
import { GetUncategorizedTransactionsQueryDto } from '../dtos/GetUncategorizedTransactionsQuery.dto';
import { TenantModelProxy } from '@/modules/System/models/TenantBaseModel';
import { initialize } from 'objection';

@Injectable()
export class GetUncategorizedTransactions {
  /**
   * @param {TransformerInjectable} transformer
   * @param {UncategorizedBankTransaction.name} uncategorizedBankTransactionModel
   */
  constructor(
    private readonly transformer: TransformerInjectable,

    @Inject(UncategorizedBankTransaction.name)
    private readonly uncategorizedBankTransactionModel: TenantModelProxy<
      typeof UncategorizedBankTransaction
    >,
  ) {}

  /**
   * Retrieves the uncategorized cashflow transactions.
   * @param {number} accountId - Account Id.
   * @param {IGetUncategorizedTransactionsQuery} query - Query.
   */
  public async getTransactions(
    accountId: number,
    query: GetUncategorizedTransactionsQueryDto,
  ) {
    // Parsed query with default values.
    const _query = {
      page: 1,
      pageSize: 20,
      ...query,
    };
    const model = this.uncategorizedBankTransactionModel();
    const recognizedModel =
      model.getRelation('recognizedTransaction').relatedModelClass;
    // Pagination builds a joined count query before Objection can lazily fetch
    // metadata. Make the inbox work even before the account summary is loaded.
    await initialize(model.knex(), [
      model,
      model.getRelation('account').relatedModelClass,
      recognizedModel,
      recognizedModel.getRelation('assignAccount').relatedModelClass,
      model.getRelation('matchedBankTransactions').relatedModelClass,
    ]);
    const { results, pagination } =
      await model
        .query()
        .onBuild((q) => {
          q.where('accountId', accountId);
          q.where('categorized', false);

          q.modify('notExcluded');
          q.modify('notPending');

          q.withGraphFetched('account');
          q.withGraphFetched('recognizedTransaction.assignAccount');

          q.withGraphJoined('matchedBankTransactions');

          q.whereNull('matchedBankTransactions.id');
          const dateOrder = _query.dateSortOrder === 'asc' ? 'asc' : 'desc';
          q.orderBy('uncategorized_cashflow_transactions.date', dateOrder);
          q.orderBy('uncategorized_cashflow_transactions.id', dateOrder);

          if (_query.minDate) {
            q.modify('fromDate', _query.minDate);
          }
          if (_query.maxDate) {
            q.modify('toDate', _query.maxDate);
          }
          if (_query.minAmount) {
            q.modify('minAmount', _query.minAmount);
          }
          if (_query.maxAmount) {
            q.modify('maxAmount', _query.maxAmount);
          }
        })
        .pagination(_query.page - 1, _query.pageSize);

    const data = await this.transformer.transform(
      results,
      new UncategorizedTransactionTransformer(),
    );
    return {
      data,
      pagination,
    };
  }
}

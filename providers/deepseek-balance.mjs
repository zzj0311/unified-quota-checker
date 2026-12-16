import { balanceAmount, requestBalance } from '../src/balance.mjs';
import { ProviderError } from '../src/model.mjs';

export default {
  apiVersion: 1, id: 'deepseek-balance', label: 'DeepSeek', kind: 'balance',
  async collect(account, context) {
    const reply = await requestBalance(account, context, 'DEEPSEEK_API_KEY', 'https://api.deepseek.com/user/balance');
    const balances = (Array.isArray(reply?.balance_infos) ? reply.balance_infos : []).flatMap(item => {
      const total = balanceAmount(item?.total_balance);
      if (!['CNY', 'USD'].includes(item?.currency) || total === null) return [];
      const components = [
        { label: 'Topped up', amount: balanceAmount(item.topped_up_balance) },
        { label: 'Granted', amount: balanceAmount(item.granted_balance) },
      ].filter(component => component.amount !== null);
      return [{ currency: item.currency, total, components }];
    });
    if (!balances.length) throw new ProviderError('DeepSeek returned no usable balance.');
    return { source: 'DeepSeek API', quotas: [], balances,
      apiAvailable: typeof reply.is_available === 'boolean' ? reply.is_available : undefined };
  },
};

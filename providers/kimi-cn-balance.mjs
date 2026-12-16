import { balanceAmount, requestBalance } from '../src/balance.mjs';
import { ProviderError } from '../src/model.mjs';

export default {
  apiVersion: 1, id: 'kimi-cn-balance', label: 'Kimi China', kind: 'balance',
  async collect(account, context) {
    const reply = await requestBalance(account, context, 'MOONSHOT_CN_API_KEY', 'https://api.moonshot.cn/v1/users/me/balance');
    const total = balanceAmount(reply?.data?.available_balance);
    if (reply?.code !== 0 || reply.status !== true || total === null) {
      throw new ProviderError('Kimi China returned no usable balance.');
    }
    const components = [
      { label: 'Cash', amount: balanceAmount(reply.data.cash_balance) },
      { label: 'Vouchers', amount: balanceAmount(reply.data.voucher_balance) },
    ].filter(item => item.amount !== null);
    return { source: 'Kimi China API', quotas: [], balances: [{ currency: 'CNY', total, components }] };
  },
};

import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { WalletService } from './wallet.service';
import { RedisService } from '../redis/redis.service';
import { EvmProvider } from '../blockchain/providers/evm.provider';
import { SolanaProvider } from '../blockchain/providers/solana.provider';
import { Web3Provider } from '../blockchain/providers/web3.provider';
import { TonProvider } from '../blockchain/providers/ton.provider';
import { MoralisProvider } from '../blockchain/providers/moralis.provider';
import { MetaplexProvider } from '../blockchain/providers/metaplex.provider';
import { WALLET_BALANCE_CHANGED } from './events/wallet-balance-changed.event';

const TEST_ADDRESS = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';

const mockRedis = {
  get: jest.fn(),
  set: jest.fn(),
  hset: jest.fn(),
  hgetall: jest.fn(),
  lrange: jest.fn(),
};

const mockSolana = {
  connection: {
    getBalance: jest.fn(),
    getSignaturesForAddress: jest.fn(),
  },
  symbol: 'SOL',
  decimals: 9,
};

const mockEvents = {
  emit: jest.fn(),
};

const mockConfig = {
  get: jest.fn((key: string, defaultVal?: string) => {
    if (key === 'NETWORK') return 'solana';
    return defaultVal ?? '';
  }),
};

describe('WalletService', () => {
  let service: WalletService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WalletService,
        { provide: RedisService, useValue: mockRedis },
        { provide: EvmProvider, useValue: {} },
        { provide: SolanaProvider, useValue: mockSolana },
        { provide: Web3Provider, useValue: {} },
        { provide: TonProvider, useValue: {} },
        { provide: MoralisProvider, useValue: {} },
        { provide: MetaplexProvider, useValue: {} },
        { provide: ConfigService, useValue: mockConfig },
        { provide: EventEmitter2, useValue: mockEvents },
      ],
    }).compile();

    service = module.get<WalletService>(WalletService);
  });

  describe('getBalance', () => {
    it('should return cached balance when available', async () => {
      const cachedData = {
        address: TEST_ADDRESS,
        balance: '100.000000',
        symbol: 'SOL',
        network: 'solana',
        cached: false,
      };
      mockRedis.get.mockResolvedValue(JSON.stringify(cachedData));

      const result = await service.getBalance(TEST_ADDRESS);

      expect(result.cached).toBe(true);
      expect(result.balance).toBe('100.000000');
      expect(mockSolana.connection.getBalance).not.toHaveBeenCalled();
    });

    it('should fetch from blockchain and cache when no cache', async () => {
      mockRedis.get.mockResolvedValue(null);
      mockSolana.connection.getBalance.mockResolvedValue(1500000000); // 1.5 SOL

      const result = await service.getBalance(TEST_ADDRESS);

      expect(result.cached).toBe(false);
      expect(result.balance).toBe('1.500000');
      expect(result.symbol).toBe('SOL');
      expect(result.network).toBe('solana');
      expect(mockRedis.set).toHaveBeenCalledWith(
        `balance:${TEST_ADDRESS}`,
        expect.any(String),
        30,
      );
    });

    it('should throw and log on blockchain error', async () => {
      mockRedis.get.mockResolvedValue(null);
      mockSolana.connection.getBalance.mockRejectedValue(new Error('RPC error'));

      await expect(service.getBalance(TEST_ADDRESS)).rejects.toThrow('RPC error');
    });
  });

  describe('getTransactions', () => {
    it('should return cached transactions when available', async () => {
      const cachedData = {
        address: TEST_ADDRESS,
        transactions: [],
        network: 'solana',
        cached: false,
      };
      mockRedis.get.mockResolvedValue(JSON.stringify(cachedData));

      const result = await service.getTransactions(TEST_ADDRESS, 5);

      expect(result.cached).toBe(true);
      expect(mockSolana.connection.getSignaturesForAddress).not.toHaveBeenCalled();
    });

    it('should fetch and map transactions from blockchain', async () => {
      mockRedis.get.mockResolvedValue(null);
      mockSolana.connection.getSignaturesForAddress.mockResolvedValue([
        { signature: 'sig1', blockTime: 1700000000, err: null },
        { signature: 'sig2', blockTime: 1700001000, err: { code: 1 } },
      ]);

      const result = await service.getTransactions(TEST_ADDRESS, 2);

      expect(result.cached).toBe(false);
      expect(result.transactions).toHaveLength(2);
      expect(result.transactions[0].hash).toBe('sig1');
      expect(result.transactions[0].status).toBe('success');
      expect(result.transactions[1].status).toBe('failed');
      expect(mockRedis.set).toHaveBeenCalledWith(
        `txs:${TEST_ADDRESS}:2`,
        expect.any(String),
        60,
      );
    });
  });

  describe('watchWallet', () => {
    it('should save wallet to Redis and return success', async () => {
      const dto = { address: TEST_ADDRESS, label: 'Test' };

      const result = await service.watchWallet(dto);

      expect(result).toEqual({ success: true, address: TEST_ADDRESS });
      expect(mockRedis.hset).toHaveBeenCalledWith(
        'watchlist',
        TEST_ADDRESS,
        expect.stringContaining(TEST_ADDRESS),
      );
    });
  });

  describe('getWatchedWallets', () => {
    it('should return wallets with balances', async () => {
      mockRedis.hgetall.mockResolvedValue({
        [TEST_ADDRESS]: JSON.stringify({
          address: TEST_ADDRESS,
          label: 'Test',
          addedAt: 1700000000000,
        }),
      });
      mockRedis.get.mockResolvedValueOnce(null).mockResolvedValueOnce(null); // no cache, no prev balance
      mockSolana.connection.getBalance.mockResolvedValue(2000000000); // 2 SOL

      const result = await service.getWatchedWallets();

      expect(result).toHaveLength(1);
      expect(result[0].address).toBe(TEST_ADDRESS);
      expect(result[0].balance).toBe('2.000000');
      expect(result[0].label).toBe('Test');
    });

    it('should emit event when balance changes', async () => {
      mockRedis.hgetall.mockResolvedValue({
        [TEST_ADDRESS]: JSON.stringify({
          address: TEST_ADDRESS,
          label: 'Test',
          addedAt: 1700000000000,
        }),
      });
      // First get: no balance cache, second get: previous balance exists
      mockRedis.get.mockResolvedValueOnce(null).mockResolvedValueOnce('1.000000');
      mockSolana.connection.getBalance.mockResolvedValue(2000000000); // 2 SOL

      await service.getWatchedWallets();

      expect(mockEvents.emit).toHaveBeenCalledWith(
        WALLET_BALANCE_CHANGED,
        expect.objectContaining({
          address: TEST_ADDRESS,
          previousBalance: '1.000000',
          currentBalance: '2.000000',
        }),
      );
    });
  });

  describe('getAlerts', () => {
    it('should return parsed alerts from Redis', async () => {
      const alert = {
        address: TEST_ADDRESS,
        network: 'solana',
        symbol: 'SOL',
        previousBalance: '1.000000',
        currentBalance: '2.000000',
        detectedAt: 1700000000000,
      };
      mockRedis.lrange.mockResolvedValue([JSON.stringify(alert)]);

      const result = await service.getAlerts();

      expect(result).toHaveLength(1);
      expect(result[0].address).toBe(TEST_ADDRESS);
      expect(result[0].previousBalance).toBe('1.000000');
    });

    it('should return empty array when no alerts', async () => {
      mockRedis.lrange.mockResolvedValue([]);

      const result = await service.getAlerts();

      expect(result).toEqual([]);
    });
  });
});

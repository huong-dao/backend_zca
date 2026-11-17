import { PublicZaloSendService } from './public-zalo-send.service';

type Stored = {
  senderId: string;
  peerPhone: string;
  createdAt: Date;
  sentAt: Date;
};

const store: Stored[] = [];
let clock = 1_700_000_000_000;

jest.mock('../messages/persist-sent-messages.util', () => ({
  persistSentMessagesWithMedia: jest.fn(
    (
      _prisma: unknown,
      _result: unknown,
      ctx: { senderId: string; peerPhone: string },
    ) => {
      store.push({
        senderId: ctx.senderId,
        peerPhone: ctx.peerPhone,
        createdAt: new Date(clock),
        sentAt: new Date(clock),
      });
      return Promise.resolve([{ id: 'm' }]);
    },
  ),
  linkMediaToFailedMessage: jest.fn(),
}));

jest.mock('../messages/log-failed-message.util', () => ({
  logFailedMessage: jest.fn(() => Promise.resolve(null)),
}));

const CHILDREN = ['A', 'B', 'C'].map((n) => ({
  id: `child-${n}`,
  zaloId: `zalo-${n}`,
  phone: null,
  name: `Child ${n}`,
  status: 'ACTIVE',
}));

function build(opts: { online: string[]; intervalMinutes: number }) {
  const prisma = {
    message: {
      findFirst: jest.fn(({ where }: { where: { peerPhone: string } }) => {
        const rows = store
          .filter((m) => m.peerPhone === where.peerPhone)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        const r = rows[0];
        if (!r) return Promise.resolve(null);
        const child = CHILDREN.find((c) => c.id === r.senderId);
        return Promise.resolve({ ...r, sender: { name: child?.name ?? null } });
      }),
      groupBy: jest.fn(({ where }: { where: { senderId: { in: string[] } } }) => {
        const out: { senderId: string; _max: { createdAt: Date | null } }[] = [];
        for (const id of where.senderId.in) {
          const rows = store.filter((m) => m.senderId === id);
          if (rows.length) {
            out.push({
              senderId: id,
              _max: {
                createdAt: new Date(
                  Math.max(...rows.map((r) => r.createdAt.getTime())),
                ),
              },
            });
          }
        }
        return Promise.resolve(out);
      }),
    },
  };
  const sendMessage = jest.fn(() => Promise.resolve({ result: {} }));
  const findUser = jest.fn(({ phoneNumber }: { phoneNumber: string }) =>
    Promise.resolve({ user: { uid: `uid-${phoneNumber}` } }),
  );
  const service = new PublicZaloSendService(
    { validateSecretKey: jest.fn(() => Promise.resolve({ id: 'k' })) } as never,
    prisma as never,
    {
      getMessageIntervalMinutes: jest.fn(() =>
        Promise.resolve(opts.intervalMinutes),
      ),
    } as never,
    {
      listActiveChildrenForPublicDm: jest.fn(() => Promise.resolve(CHILDREN)),
    } as never,
    {
      findSessionIdsByZaloUids: jest.fn((uids: string[]) => {
        const m = new Map<string, string>();
        for (const c of CHILDREN) {
          if (opts.online.includes(c.id) && uids.includes(c.zaloId)) {
            m.set(c.zaloId, `sess-${c.id}`);
          }
        }
        return Promise.resolve(m);
      }),
    } as never,
    { sendMessage, findUser } as never,
    {} as never,
  );
  const send = (phone: string) =>
    service.send('key', { target: phone, content: 'hi' });
  const sentBy = (res: Awaited<ReturnType<typeof send>>) =>
    (res.data?.sentBy as { id: string } | undefined)?.id;
  return { send, sentBy, sendMessage };
}

describe('PublicZaloSendService DM routing', () => {
  beforeEach(() => {
    store.length = 0;
    clock = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
  });
  afterEach(() => jest.restoreAllMocks());

  it('chia đều theo vòng A,B,C cho các số khác nhau', async () => {
    const { send, sentBy } = build({
      online: CHILDREN.map((c) => c.id),
      intervalMinutes: 5,
    });
    const order: string[] = [];
    for (let i = 0; i < 10; i++) {
      clock += 1000;
      const res = await send(`09000000${String(i).padStart(2, '0')}`);
      expect(res.code).toBe(0);
      order.push(sentBy(res)!);
    }
    expect(order).toEqual(
      [0, 1, 2, 0, 1, 2, 0, 1, 2, 0].map((i) => CHILDREN[i]!.id),
    );
  });

  it('chia đều khi các request chạy đồng thời', async () => {
    const { send, sentBy } = build({
      online: CHILDREN.map((c) => c.id),
      intervalMinutes: 5,
    });
    const results = await Promise.all(
      [0, 1, 2].map((i) => send(`09100000${i}0`.slice(0, 10))),
    );
    expect(new Set(results.map(sentBy)).size).toBe(3);
  });

  it('cùng số: dùng lại child cũ và chặn (code 14) trong thời gian chờ', async () => {
    const { send, sentBy } = build({
      online: CHILDREN.map((c) => c.id),
      intervalMinutes: 5,
    });
    const first = await send('0912345678');
    const firstChild = sentBy(first);
    clock += 60_000;
    const blocked = await send('0912345678');
    expect(blocked.code).toBe(14);
    expect(blocked.data?.retryAfterSeconds).toBe(240);
    clock += 5 * 60_000;
    const second = await send('0912345678');
    expect(second.code).toBe(0);
    expect(sentBy(second)).toBe(firstChild);
  });

  it('child cũ không đăng nhập: chuyển sang child khác, vẫn tôn trọng thời gian chờ', async () => {
    const online = CHILDREN.map((c) => c.id);
    const first = build({ online, intervalMinutes: 5 });
    const r1 = await first.send('0912345678');
    const oldChild = first.sentBy(r1)!;

    clock += 60_000;
    const fallback = build({
      online: online.filter((id) => id !== oldChild),
      intervalMinutes: 5,
    });
    expect((await fallback.send('0912345678')).code).toBe(14);

    clock += 5 * 60_000;
    const r2 = await fallback.send('0912345678');
    expect(r2.code).toBe(0);
    expect(fallback.sentBy(r2)).not.toBe(oldChild);
  });

  it('không có child nào đăng nhập: code 9', async () => {
    const { send } = build({ online: [], intervalMinutes: 5 });
    expect((await send('0912345678')).code).toBe(9);
  });

  it('chỉ có 1 child: dùng child đó cho mọi số', async () => {
    const { send, sentBy } = build({
      online: ['child-B'],
      intervalMinutes: 5,
    });
    for (let i = 0; i < 3; i++) {
      clock += 1000;
      const res = await send(`09200000${i}0`.slice(0, 10));
      expect(sentBy(res)).toBe('child-B');
    }
  });
});

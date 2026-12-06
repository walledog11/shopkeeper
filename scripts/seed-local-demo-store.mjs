// Seeds inbox customers and a couple of tickets for the local Shopify demo store
// so the dashboard customers / orders UI has activity to render next to the
// in-process simulator catalog.
//
// Run: node scripts/seed-local-demo-store.mjs [--org <organization id>]
// Without --org it seeds the newest workspace that simulate:operator did not make.
import { parseArgs } from 'node:util';
import { loadLocalEnv } from './load-local-env.mjs';

loadLocalEnv();

const { db } = await import('@shopkeeper/db');

const now = Date.now();
const ago = (minutes) => new Date(now - minutes * 60_000);

// aiTitle and aiSummary are what the inbound classifier would have written, so
// the demo's cards read the way they do on a live store.
const FIXTURES = [
  {
    name: 'Maya Ellison',
    platformId: 'maya.ellison@example.com',
    shopifyCustomerId: '1001',
    channelType: 'email',
    subject: 'Where is my order?',
    tag: 'Shipping',
    minutesAgo: 18,
    customerText: "Hi! I ordered the flax duvet set (order #1042) and the tracking hasn't moved in five days. Is it lost?",
    aiTitle: 'Where Is Order #1042',
    aiSummary: "Customer says tracking for order #1042, a flax duvet set, hasn't moved in five days and asks whether it is lost.",
  },
  {
    name: 'Devon Park',
    platformId: 'devon.park@example.com',
    shopifyCustomerId: '1002',
    channelType: 'email',
    subject: 'Damaged on arrival',
    tag: 'Returns',
    minutesAgo: 44,
    customerText: 'The duvet arrived with a six-inch tear along the bottom seam. Order #1051 — I would like a refund.',
    aiTitle: 'Torn Duvet Refund Request',
    aiSummary: 'Customer received the duvet from order #1051 with a six-inch tear along the bottom seam and wants a refund.',
  },
  {
    name: 'Priya Raman',
    platformId: 'priya.raman@example.com',
    shopifyCustomerId: '1003',
    channelType: 'email',
    subject: 'Re: Order #1033 — this is my third email',
    tag: 'needs_human',
    minutesAgo: 130,
    customerText: "This is my third email about order #1033. If I don't hear back today I'm filing a chargeback.",
    aiTitle: 'Third Email About Order #1033',
    aiSummary: "Customer has emailed three times about order #1033 and will file a chargeback if they don't hear back today.",
  },
  {
    name: 'Rina Kobayashi',
    platformId: 'rina.kobayashi@example.com',
    shopifyCustomerId: '1007',
    channelType: 'ig_dm',
    subject: null,
    tag: 'Product Inquiry',
    minutesAgo: 96,
    customerText: 'do the framed prints ship to canada? and is there duty on top',
    aiTitle: 'Framed Prints Shipping to Canada',
    aiSummary: 'Customer asks whether framed prints ship to Canada and whether duty is charged on top.',
  },
];

async function main() {
  const { values } = parseArgs({ options: { org: { type: 'string' } } });
  const org = await db.organization.findFirst({
    where: values.org ? { id: values.org } : { NOT: { clerkOrgId: { startsWith: 'simulate_operator_' } } },
    orderBy: { createdAt: 'desc' },
    include: {
      integrations: {
        where: { platform: 'shopify' },
        select: { id: true, externalAccountId: true, metadata: true },
      },
    },
  });
  if (!org) {
    throw new Error(values.org
      ? `No workspace ${values.org}.`
      : 'No local organization found. Start the dashboard and complete onboarding first.');
  }

  const simulated = org.integrations.find((row) => (
    row.externalAccountId === 'demo-store.shopkeeper.test'
    || (row.metadata && typeof row.metadata === 'object' && row.metadata.simulated === true)
  ));
  if (simulated) {
    await db.integration.update({
      where: { id: simulated.id },
      data: { accessToken: 'shopkeeper-development-simulator' },
    });
  }

  for (const fixture of FIXTURES) {
    const customer = await db.customer.upsert({
      where: {
        organizationId_platformId: {
          organizationId: org.id,
          platformId: fixture.platformId,
        },
      },
      update: { name: fixture.name },
      create: {
        organizationId: org.id,
        name: fixture.name,
        platformId: fixture.platformId,
      },
    });

    const existing = await db.thread.findFirst({
      where: {
        organizationId: org.id,
        customerId: customer.id,
        channelType: fixture.channelType,
        deletedAt: null,
      },
      select: { id: true },
    });
    if (existing) continue;

    const thread = await db.thread.create({
      data: {
        organizationId: org.id,
        customerId: customer.id,
        channelType: fixture.channelType,
        status: 'open',
        subject: fixture.subject,
        tag: fixture.tag,
        shopifyCustomerId: fixture.shopifyCustomerId,
        lastMessageAt: ago(fixture.minutesAgo),
        lastMessageSenderType: 'customer',
        aiTitle: fixture.aiTitle,
        aiSummary: fixture.aiSummary,
      },
    });
    await db.message.create({
      data: {
        organizationId: org.id,
        threadId: thread.id,
        senderType: 'customer',
        contentText: fixture.customerText,
        sentAt: ago(fixture.minutesAgo),
      },
    });
  }

  const shop = org.integrations[0]?.externalAccountId ?? 'demo-store.shopkeeper.test';
  console.log('[seed-local-demo-store] ready', {
    organization: org.name,
    shop,
    customers: await db.customer.count({ where: { organizationId: org.id } }),
    threads: await db.thread.count({ where: { organizationId: org.id, deletedAt: null } }),
  });
}

try {
  await main();
} finally {
  await db.$disconnect();
}

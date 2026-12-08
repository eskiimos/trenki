const { config } = require('dotenv')
const { PrismaPg } = require('@prisma/adapter-pg')
const { PrismaClient } = require('../generated/prisma')

function createPrismaClient(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) {
    config({ path: ['.env.local', '.env'], quiet: true })
    connectionString = process.env.DATABASE_URL
  }

  const url = connectionString ? new URL(connectionString) : undefined
  const params = url?.searchParams ?? new URLSearchParams()

  // Preserve Prisma 6 TLS behavior for existing sslmode=require URLs without a CA.
  const usesLegacyTls = params.get('sslmode') === 'require'
    && params.get('sslaccept') !== 'strict'
    && !params.has('sslrootcert')
    && !params.has('sslcert')
    && !params.has('uselibpqcompat')
  if (usesLegacyTls) {
    params.set('uselibpqcompat', 'true')
  }
  const schema = params.get('schema') || undefined
  const connectionLimit = params.get('connection_limit')
  const connectTimeout = params.get('connect_timeout')

  const adapter = new PrismaPg({
    connectionString: url?.href,
    max: connectionLimit ? Number(connectionLimit) : undefined,
    connectionTimeoutMillis: connectTimeout ? Number(connectTimeout) * 1000 : 5000,
  }, { schema })

  return new PrismaClient({ adapter })
}

module.exports = { createPrismaClient }

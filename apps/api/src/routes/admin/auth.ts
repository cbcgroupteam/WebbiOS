import { Hono } from 'hono'
import { sign } from 'hono/jwt'
import { getDb } from '../../db'
import { wbUsers, wbSessions, wbRoles, wbRolePermissions, wbPermissions } from '@webbios/db/src/schema'
import { eq, lt } from 'drizzle-orm'
import { verifyPassword, generateToken } from '../../utils/crypto'
import { ulid } from 'ulid'
import { authMiddleware } from '../../middlewares/auth'

type Bindings = {
  DB: D1Database
  JWT_SECRET: string
}

const authApp = new Hono<{ Bindings: Bindings }>()

authApp.post('/login', async (c) => {
  const body = await c.req.json()
  const { email, password } = body

  if (!email || !password) {
    return c.json({ error: 'Email and password are required' }, 400)
  }

  const db = getDb(c.env.DB)

  // 1. Find user by email
  const userRecords = await db.select({
    id: wbUsers.id,
    email: wbUsers.email,
    passwordHash: wbUsers.passwordHash,
    firstName: wbUsers.firstName,
    lastName: wbUsers.lastName,
    avatarUrl: wbUsers.avatarUrl,
    status: wbUsers.status,
    roleId: wbUsers.roleId,
    roleSlug: wbRoles.slug,
    roleName: wbRoles.name
  })
  .from(wbUsers)
  .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
  .where(eq(wbUsers.email, email))
  .limit(1)

  const user = userRecords[0]

  if (!user) {
    return c.json({ error: 'Invalid email or password' }, 401)
  }

  if (user.status !== 'active') {
    return c.json({ error: 'Account is deactivated' }, 403)
  }

  // 2. Verify password
  const isValid = await verifyPassword(password, user.passwordHash)
  if (!isValid) {
    return c.json({ error: 'Invalid email or password' }, 401)
  }

  // 3. Update lastLoginAt
  await db.update(wbUsers).set({ lastLoginAt: new Date().toISOString() }).where(eq(wbUsers.id, user.id))

  // 4. Fail-closed JWT secret check & session creation
  const secret = c.env.JWT_SECRET
  if (!secret || typeof secret !== 'string' || secret.trim().length === 0) {
    return c.json({ error: 'Authentication service misconfigured' }, 500)
  }

  const sessionId = ulid()
  const payload = {
    sub: user.id,
    sid: sessionId,
    role: user.roleSlug,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 2, // 2 hours
  }
  const accessToken = await sign(payload, secret)

  // 5. Generate Refresh Token and store session
  const refreshToken = generateToken()
  const expiresAt = new Date()
  expiresAt.setDate(expiresAt.getDate() + 30) // 30 days

  await db.insert(wbSessions).values({
    id: sessionId,
    userId: user.id,
    refreshToken,
    userAgent: c.req.header('user-agent'),
    ipAddress: c.req.header('x-real-ip') || c.req.header('cf-connecting-ip') || 'unknown',
    expiresAt: expiresAt.toISOString()
  })

  // 6. Housekeeping: remove expired sessions for this user
  await db.delete(wbSessions).where(
    lt(wbSessions.expiresAt, new Date().toISOString())
  )

  return c.json({
    accessToken,
    refreshToken,
    user: {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      avatarUrl: user.avatarUrl,
      role: user.roleSlug,
      roleName: user.roleName
    }
  })
})

authApp.post('/refresh-token', async (c) => {
  const body = await c.req.json()
  const { refreshToken } = body

  if (!refreshToken) {
    return c.json({ error: 'Refresh token is required' }, 400)
  }

  const db = getDb(c.env.DB)

  // 1. Find session
  const sessionRecords = await db.select().from(wbSessions).where(eq(wbSessions.refreshToken, refreshToken)).limit(1)
  const session = sessionRecords[0]

  if (!session) {
    return c.json({ error: 'Invalid refresh token' }, 401)
  }

  // 2. Check expiration
  if (new Date(session.expiresAt) < new Date()) {
    await db.delete(wbSessions).where(eq(wbSessions.id, session.id))
    return c.json({ error: 'Refresh token expired' }, 401)
  }

  // 3. Verify user status
  const userRecords = await db.select({
    id: wbUsers.id,
    status: wbUsers.status,
    roleSlug: wbRoles.slug
  })
  .from(wbUsers)
  .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
  .where(eq(wbUsers.id, session.userId))
  .limit(1)

  const user = userRecords[0]
  if (!user || user.status !== 'active') {
    await db.delete(wbSessions).where(eq(wbSessions.userId, session.userId))
    return c.json({ error: 'Account is deactivated or not found' }, 403)
  }

  // 4. Fail-closed JWT secret check before rotating session
  const secret = c.env.JWT_SECRET
  if (!secret || typeof secret !== 'string' || secret.trim().length === 0) {
    return c.json({ error: 'Authentication service misconfigured' }, 500)
  }

  // Token Rotation: Delete old session
  await db.delete(wbSessions).where(eq(wbSessions.id, session.id))

  // 5. Generate new tokens bound to rotated session ID
  const newSessionId = ulid()
  const payload = {
    sub: user.id,
    sid: newSessionId,
    role: user.roleSlug,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 2, // 2 hours
  }
  const newAccessToken = await sign(payload, secret)
  
  const newRefreshToken = generateToken()
  const expiresAt = new Date()
  expiresAt.setDate(expiresAt.getDate() + 30) // 30 days

  await db.insert(wbSessions).values({
    id: newSessionId,
    userId: user.id,
    refreshToken: newRefreshToken,
    userAgent: c.req.header('user-agent'),
    ipAddress: c.req.header('x-real-ip') || c.req.header('cf-connecting-ip') || 'unknown',
    expiresAt: expiresAt.toISOString()
  })

  // 6. Housekeeping (global cleanup of expired sessions could be done via cron, but we can do a lightweight one here)
  // To avoid slowing down every request, we skip global cleanup and rely on the one in /login.

  return c.json({
    accessToken: newAccessToken,
    refreshToken: newRefreshToken
  })
})

authApp.get('/me', authMiddleware, async (c) => {
  const userPayload = c.get('user')
  const db = getDb(c.env.DB)

  const userRecords = await db.select({
    id: wbUsers.id,
    email: wbUsers.email,
    firstName: wbUsers.firstName,
    lastName: wbUsers.lastName,
    avatarUrl: wbUsers.avatarUrl,
    roleSlug: wbRoles.slug,
    roleName: wbRoles.name
  })
  .from(wbUsers)
  .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
  .where(eq(wbUsers.id, userPayload.sub))
  .limit(1)

  const user = userRecords[0]
  if (!user) {
    return c.json({ error: 'User not found' }, 404)
  }

  // Get permissions
  let permSlugs: string[] = []
  
  if (user.roleSlug === 'owner') {
    const allPerms = await db.select({ slug: wbPermissions.slug }).from(wbPermissions)
    permSlugs = allPerms.map(p => p.slug)
  } else {
    const userPerms = await db.select({ slug: wbPermissions.slug })
      .from(wbUsers)
      .innerJoin(wbRolePermissions, eq(wbUsers.roleId, wbRolePermissions.roleId))
      .innerJoin(wbPermissions, eq(wbRolePermissions.permissionId, wbPermissions.id))
      .where(eq(wbUsers.id, user.id))
    
    permSlugs = userPerms.map(p => p.slug)
  }

  return c.json({
    user: {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      avatarUrl: user.avatarUrl,
      role: user.roleSlug,
      roleName: user.roleName
    },
    permissions: permSlugs
  })
})

authApp.post('/update-profile', authMiddleware, async (c) => {
  try {
    const userPayload = c.get('user')
    const body = await c.req.json()
    const { firstName, lastName, avatarUrl } = body
    
    if (!firstName || !lastName) {
      return c.json({ error: 'First name and last name are required' }, 400)
    }

    const db = getDb(c.env.DB)
    
    const updateData: any = { firstName, lastName }
    if (avatarUrl !== undefined) {
      updateData.avatarUrl = avatarUrl
    }
    
    await db.update(wbUsers).set(updateData).where(eq(wbUsers.id, userPayload.sub))
    
    return c.json({ success: true, message: 'Profile updated successfully' })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

authApp.post('/change-password', authMiddleware, async (c) => {
  try {
    const userPayload = c.get('user')
    const body = await c.req.json()
    const { currentPassword, newPassword } = body
    
    if (!currentPassword || !newPassword) {
      return c.json({ error: 'Current and new password are required' }, 400)
    }

    if (newPassword.length < 8) {
      return c.json({ error: 'Password must be at least 8 characters' }, 400)
    }

    const db = getDb(c.env.DB)
    const userRecords = await db.select({ passwordHash: wbUsers.passwordHash }).from(wbUsers).where(eq(wbUsers.id, userPayload.sub)).limit(1)
    
    if (!userRecords.length) {
      return c.json({ error: 'User not found' }, 404)
    }
    
    const user = userRecords[0]
    const isValid = await verifyPassword(currentPassword, user.passwordHash)
    if (!isValid) {
      return c.json({ error: 'Incorrect current password' }, 400)
    }

    const { hashPassword } = await import('../../utils/crypto')
    const newHash = await hashPassword(newPassword)
    
    await db.update(wbUsers).set({ passwordHash: newHash }).where(eq(wbUsers.id, userPayload.sub))
    
    return c.json({ success: true, message: 'Password changed successfully' })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

export default authApp

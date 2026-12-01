// Do Node and Bun give the same results for every crypto and encoding step Baileys rc14 uses with WhatsApp?
//
//   node bench/compat.ts write <file>   compute fixed-input results and encrypt sample messages, save to <file>
//   bun  bench/compat.ts verify <file>  recompute the fixed-input results and decrypt what the other runtime saved
//
// Run write on one runtime and verify on the other, then swap. Offline; no WhatsApp account involved.
//
// Two kinds of checks:
// 1. Fixed inputs, fixed outputs. Each step gets the same made-up bytes on both runtimes, and the output is compared
//    by a short hash. A difference means the runtimes disagree on that step.
// 2. Cross-runtime decryption. Signal-protocol encryption uses fresh random keys, so outputs never repeat. Instead,
//    one runtime encrypts and the other must decrypt: a pairwise Signal session (one person to another) and a
//    group "sender key" (one person to a group), the two ways WhatsApp messages are encrypted.
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import {
  aesDecryptGCM,
  aesEncrypWithIV, // sic: Baileys spells it this way
  aesEncryptCTR,
  aesEncryptGCM,
  BufferJSON,
  Curve,
  decodeBinaryNode,
  derivePairingCodeKey,
  encodeBinaryNode,
  generateSignalPubKey,
  getMediaKeys,
  hkdf,
  hmacSign,
  initAuthCreds,
  LT_HASH_ANTI_TAMPERING,
  md5,
  proto,
  unpadRandomMax16,
  writeRandomPadMax16,
} from 'baileys'
import { expandAppStateKeys } from 'whatsapp-rust-bridge'
import { memKeyStore, signalRepository } from './common.ts'

/** First 16 hex characters of SHA-256: enough to tell two outputs apart. */
const shortHash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex').slice(0, 16)

/** Made-up but repeatable input bytes. Different seeds give different bytes. */
const testBytes = (length: number, seed: number) =>
  Buffer.from(Array.from({ length }, (_, i) => (i * 31 + seed) & 0xff))

const runtimeName = () => (process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`)

/** X25519 public key for a given private key, through node:crypto (libsignal's curve.js does the same). */
function x25519PublicKey(privateKey: Buffer): Buffer {
  const pkcs8Prefix = Buffer.from([48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 110, 4, 34, 4, 32])
  const key = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, privateKey]), format: 'der', type: 'pkcs8' })
  return createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(12)
}

/** Check 1: every step with fixed inputs. Values are short hashes, or 'ok' / 'BAD' for round trips. */
async function fixedInputResults(): Promise<Record<string, string>> {
  const key = testBytes(32, 1)
  const gcmIv = testBytes(12, 2)
  const cbcIv = testBytes(16, 3)
  const extraData = testBytes(5, 4)
  const plaintext = testBytes(1000, 5)

  // WhatsApp's binary XML-like wire format ("binary nodes").
  const node = {
    tag: 'message',
    attrs: {
      from: '120363000001@g.us',
      participant: '111@s.whatsapp.net',
      id: 'ABCDEF0123',
      t: '1794560000',
      type: 'text',
    },
    content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: testBytes(200, 8) }],
  }
  const nodeBytes = encodeBinaryNode(node as any)
  const nodeBack: any = await decodeBinaryNode(nodeBytes)

  // A message body in WhatsApp's protobuf schema.
  const messageBytes = proto.Message.encode({
    extendedTextMessage: { text: '你好 @111', contextInfo: { mentionedJid: ['111@s.whatsapp.net'] } },
  }).finish()

  const mediaKeys = await getMediaKeys(testBytes(32, 9), 'image')
  const appStateKeys = expandAppStateKeys(testBytes(32, 10)) // WebAssembly, from whatsapp-rust-bridge
  const ltHash = LT_HASH_ANTI_TAMPERING.subtractThenAdd(
    testBytes(128, 11),
    [testBytes(32, 12)],
    [testBytes(32, 13), testBytes(32, 14)],
  )
  const sharedSecret = Curve.sharedKey(testBytes(32, 6), generateSignalPubKey(x25519PublicKey(testBytes(32, 7))))

  return {
    // Key derivation and hashing. hkdf and md5 come from whatsapp-rust-bridge (WebAssembly).
    hkdf: shortHash(hkdf(key, 112, { info: 'WhatsApp Image Keys', salt: cbcIv })),
    md5: shortHash(md5(plaintext)),
    hmacSha256: shortHash(hmacSign(plaintext, key)),
    hmacSha512: shortHash(hmacSign(plaintext, key, 'sha512')),
    // Ciphers: GCM frames the noise transport, CTR and CBC are used for app state and media.
    aesGcm: shortHash(aesEncryptGCM(plaintext, key, gcmIv, extraData)),
    aesGcmRoundTrip:
      shortHash(aesDecryptGCM(aesEncryptGCM(plaintext, key, gcmIv, extraData), key, gcmIv, extraData)) ===
      shortHash(plaintext)
        ? 'ok'
        : 'BAD',
    aesCtr: shortHash(aesEncryptCTR(plaintext, key, cbcIv)),
    aesCbc: shortHash(aesEncrypWithIV(plaintext, key, cbcIv)),
    // Pairing-code login derives its key with PBKDF2 through crypto.subtle (Web Crypto).
    pairingCodeKey: shortHash(await derivePairingCodeKey('ABCD1234', testBytes(32, 15))),
    // Curve25519 key agreement, as used in the noise handshake and Signal sessions.
    x25519SharedSecret: shortHash(sharedSecret),
    binaryNode: shortHash(nodeBytes),
    binaryNodeRoundTrip:
      nodeBack.tag === 'message' &&
      nodeBack.attrs.id === 'ABCDEF0123' &&
      shortHash(nodeBack.content[0].content) === shortHash(testBytes(200, 8))
        ? 'ok'
        : 'BAD',
    protobuf: shortHash(messageBytes),
    protobufRoundTrip: proto.Message.decode(messageBytes).extendedTextMessage?.text === '你好 @111' ? 'ok' : 'BAD',
    randomPaddingRoundTrip:
      unpadRandomMax16(writeRandomPadMax16(messageBytes)).length === messageBytes.length ? 'ok' : 'BAD',
    mediaKeys: shortHash(Buffer.concat([mediaKeys.iv!, mediaKeys.cipherKey!, mediaKeys.macKey!])),
    appStateKeys: shortHash(
      Buffer.concat([
        appStateKeys.indexKey,
        appStateKeys.valueEncryptionKey,
        appStateKeys.valueMacKey,
        appStateKeys.snapshotMacKey,
        appStateKeys.patchMacKey,
      ]),
    ),
    ltHash: shortHash(ltHash),
  }
}

// Check 2 actors: Alice sends to Bob directly and to a group Bob is in.
const ALICE = '111@s.whatsapp.net'
const BOB = '222@s.whatsapp.net'
const GROUP = '120363000001@g.us'
const SAMPLE_TEXTS = ['first message 你好', 'second', 'third with more text '.repeat(20)]
const SIGNED_TEXT = Buffer.from('signed payload')

async function write(file: string) {
  // Bob publishes his public keys (a "prekey bundle"); Alice starts a pairwise session from it.
  const bobCreds = initAuthCreds()
  const bobKeys = memKeyStore()
  const bobOneTimeKey = Curve.generateKeyPair()
  await bobKeys.keys.set({ 'pre-key': { '7': bobOneTimeKey } } as any)
  const alice = signalRepository(initAuthCreds(), memKeyStore().keys)
  await alice.injectE2ESession({
    jid: BOB,
    session: {
      registrationId: bobCreds.registrationId,
      identityKey: generateSignalPubKey(bobCreds.signedIdentityKey.public),
      signedPreKey: {
        keyId: bobCreds.signedPreKey.keyId,
        publicKey: generateSignalPubKey(bobCreds.signedPreKey.keyPair.public),
        signature: bobCreds.signedPreKey.signature,
      },
      preKey: { keyId: 7, publicKey: generateSignalPubKey(bobOneTimeKey.public) },
    },
  } as any)
  const pairwiseMessages = []
  for (const text of SAMPLE_TEXTS)
    pairwiseMessages.push(await alice.encryptMessage({ jid: BOB, data: Buffer.from(text) }))

  // Group messages: one sender key for Alice in the group, plus the message that hands it to members.
  const groupMessages = []
  let senderKeyHandover: Uint8Array | undefined
  for (const text of SAMPLE_TEXTS) {
    const sent = await alice.encryptGroupMessage({ group: GROUP, meId: ALICE, data: Buffer.from(text) })
    senderKeyHandover ??= sent.senderKeyDistributionMessage
    groupMessages.push(sent.ciphertext)
  }

  // A Curve25519 signature (XEdDSA), as on signed prekeys.
  const signingKeys = Curve.generateKeyPair()
  const saved = {
    runtime: runtimeName(),
    fixedInputResults: await fixedInputResults(),
    bob: { creds: bobCreds, keys: bobKeys.data },
    pairwiseMessages,
    groupMessages,
    senderKeyHandover,
    signature: { publicKey: signingKeys.public, value: Curve.sign(signingKeys.private, SIGNED_TEXT) },
  }
  writeFileSync(file, JSON.stringify(saved, BufferJSON.replacer))
  console.log(
    JSON.stringify({ runtime: saved.runtime, wrote: file, fixedInputResults: saved.fixedInputResults }, null, 1),
  )
}

async function verify(file: string) {
  const saved = JSON.parse(readFileSync(file, 'utf8'), BufferJSON.reviver)
  const ours = await fixedInputResults()
  const mismatched = Object.keys(ours).filter(step => ours[step] !== saved.fixedInputResults[step])

  // Bob, restored from the file, decrypts what Alice sent on the other runtime.
  const bob = signalRepository(saved.bob.creds, memKeyStore(saved.bob.keys).keys)
  const pairwise: string[] = []
  for (const [i, m] of saved.pairwiseMessages.entries()) {
    const plain = await bob.decryptMessage({ jid: ALICE, type: m.type, ciphertext: m.ciphertext })
    pairwise.push(`${m.type}:${Buffer.from(plain).toString() === SAMPLE_TEXTS[i] ? 'ok' : 'BAD'}`)
  }
  await bob.processSenderKeyDistributionMessage({
    item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: saved.senderKeyHandover },
    authorJid: ALICE,
  } as any)
  const group: string[] = []
  for (const [i, ciphertext] of saved.groupMessages.entries()) {
    const plain = await bob.decryptGroupMessage({ group: GROUP, authorJid: ALICE, msg: ciphertext })
    group.push(Buffer.from(plain).toString() === SAMPLE_TEXTS[i] ? 'ok' : 'BAD')
  }
  const signatureValid = Curve.verify(saved.signature.publicKey, SIGNED_TEXT, saved.signature.value)

  const pass = !mismatched.length && [...pairwise, ...group].every(s => s.endsWith('ok')) && signatureValid
  console.log(
    JSON.stringify(
      { runtime: runtimeName(), from: saved.runtime, mismatched, pairwise, group, signatureValid, pass },
      null,
      1,
    ),
  )
  process.exitCode = pass ? 0 : 1
}

const [mode, file] = process.argv.slice(2)
if (mode === 'write' && file) await write(file)
else if (mode === 'verify' && file) await verify(file)
else throw new Error('usage: compat.ts write|verify <file>')

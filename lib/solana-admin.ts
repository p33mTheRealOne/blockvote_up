import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  VersionedTransaction,
  SystemProgram,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

import {
  AnchorProvider,
  Program,
  type Idl,
  BN,
} from "@coral-xyz/anchor";

import bs58 from "bs58";
import { createHash } from "crypto";

import idl from "@/lib/idl/blockvote.json";

const PROGRAM_ID = new PublicKey(
  "28Pb8bp4T6Eb1pRNVYe6BUS3PRHjyr1wsha2PA4sn9Lj"
);

const RPC_URL =
  process.env.SOLANA_RPC_URL ||
  "https://api.devnet.solana.com";

let adminKeypairSingleton: Keypair | null = null;
let adminProgramSingleton: Program | null = null;

function u64Bytes(value: number | bigint): Uint8Array {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);

  view.setBigUint64(0, BigInt(value), true);

  return new Uint8Array(buffer);
}

export function deriveElectionPda(
  electionId: number | bigint
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("election"),
      Buffer.from(u64Bytes(electionId)),
    ],
    PROGRAM_ID
  );

  return pda;
}

export function deriveVoterPda(
  electionId: number | bigint,
  wallet: PublicKey
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("voter"),
      Buffer.from(u64Bytes(electionId)),
      wallet.toBuffer(),
    ],
    PROGRAM_ID
  );

  return pda;
}

function loadAdminKeypair() {
  if (adminKeypairSingleton) {
    return adminKeypairSingleton;
  }

  const secret = process.env.ADMIN_PRIVATE_KEY?.trim();

  if (!secret) {
    throw new Error(
      "ADMIN_PRIVATE_KEY is not set on the server"
    );
  }

  let secretKey: Uint8Array;

  // รองรับ Solana secret key แบบ JSON array
  // เช่น [12,34,56,78,...]
  if (secret.startsWith("[")) {
    try {
      const parsed = JSON.parse(secret);

      if (!Array.isArray(parsed)) {
        throw new Error(
          "ADMIN_PRIVATE_KEY JSON must be an array"
        );
      }

      if (
        parsed.length !== 64 &&
        parsed.length !== 32
      ) {
        throw new Error(
          `ADMIN_PRIVATE_KEY must contain 64 bytes, got ${parsed.length}`
        );
      }

      if (
        !parsed.every(
          (value) =>
            Number.isInteger(value) &&
            value >= 0 &&
            value <= 255
        )
      ) {
        throw new Error(
          "ADMIN_PRIVATE_KEY contains invalid byte values"
        );
      }

      secretKey = Uint8Array.from(parsed);
    } catch (error) {
      throw new Error(
        `Invalid ADMIN_PRIVATE_KEY JSON array: ${
          error instanceof Error
            ? error.message
            : String(error)
        }`
      );
    }
  } else {
    // รองรับ Base58 ด้วย
    try {
      secretKey = bs58.decode(secret);
    } catch {
      throw new Error(
        "ADMIN_PRIVATE_KEY must be either a Base58 private key or a JSON byte array"
      );
    }
  }

  adminKeypairSingleton =
    Keypair.fromSecretKey(secretKey);

  return adminKeypairSingleton;
}

function getAdminProgram(): Program {
  if (adminProgramSingleton) {
    return adminProgramSingleton;
  }

  const connection = new Connection(
    RPC_URL,
    "confirmed"
  );

  const adminKeypair = loadAdminKeypair();

  const wallet = {
    publicKey: adminKeypair.publicKey,

    async signTransaction<
      T extends Transaction | VersionedTransaction
    >(tx: T): Promise<T> {
      if (tx instanceof VersionedTransaction) {
        tx.sign([adminKeypair]);
      } else {
        tx.partialSign(adminKeypair);
      }

      return tx;
    },

    async signAllTransactions<
      T extends Transaction | VersionedTransaction
    >(txs: T[]): Promise<T[]> {
      for (const tx of txs) {
        if (tx instanceof VersionedTransaction) {
          tx.sign([adminKeypair]);
        } else {
          tx.partialSign(adminKeypair);
        }
      }

      return txs;
    },
  };

  const provider = new AnchorProvider(
    connection,
    wallet as any,
    {
      commitment: "confirmed",
    }
  );

  adminProgramSingleton = new Program(
    idl as Idl,
    provider
  );

  return adminProgramSingleton;
}

export async function isVoterAlreadyRegistered(
  electionId: number | bigint,
  walletAddress: string
): Promise<boolean> {
  const wallet = new PublicKey(walletAddress);

  const voterPda = deriveVoterPda(
    electionId,
    wallet
  );

  const connection = new Connection(
    RPC_URL,
    "confirmed"
  );

  const account =
    await connection.getAccountInfo(voterPda);

  return account !== null;
}

export async function registerVoterOnChain(
  electionId: number | bigint,
  walletAddress: string
): Promise<string> {
  const program: any = getAdminProgram();

  const admin = loadAdminKeypair();

  const voterWallet =
    new PublicKey(walletAddress);

  const electionPda =
    deriveElectionPda(electionId);

  const voterPda =
    deriveVoterPda(
      electionId,
      voterWallet
    );

  // Verify that this election actually exists.
  await program.account.election.fetch(
    electionPda
  );

  const tx = await program.methods
    .registerVoter(
      new BN(electionId.toString()),
      voterWallet
    )
    .accounts({
      admin: admin.publicKey,
      election: electionPda,
      voter: voterPda,
      systemProgram:
        SystemProgram.programId,
    })
    .rpc();

  return tx;
}


/* =========================================================
   AIRDROP TO VERIFIED VOTER
   โอน SOL (devnet) จาก admin wallet ให้ wallet ที่ผ่านการยืนยันตัวตน
   เพื่อใช้จ่ายค่าธรรมเนียมตอนโหวต
========================================================= */

// 0.003 SOL
export const VOTER_AIRDROP_LAMPORTS = 3_000_000;

function sleep(ms: number) {
  return new Promise((resolve) =>
    setTimeout(resolve, ms)
  );
}

export async function sendVoterAirdrop(
  electionId: number | bigint,
  walletAddress: string
): Promise<string> {
  const voterWallet = new PublicKey(walletAddress);

  /*
   * โอนให้เฉพาะ wallet ที่ลงทะเบียนสิทธิ์บนเชนแล้วเท่านั้น
   * (Voter PDA จะถูกสร้างหลังผ่านการยืนยันตัวตนครบทุกขั้นเท่านั้น)
   * RPC อาจเห็นบัญชีช้าเล็กน้อย จึงลองซ้ำไม่กี่ครั้ง
   */
  let registered = false;

  for (let attempt = 0; attempt < 4; attempt++) {
    registered = await isVoterAlreadyRegistered(
      electionId,
      walletAddress
    );

    if (registered) {
      break;
    }

    await sleep(700);
  }

  if (!registered) {
    throw new Error(
      "Wallet นี้ยังไม่ได้ลงทะเบียนสิทธิ์ จึงไม่โอน SOL ให้"
    );
  }

  const admin = loadAdminKeypair();

  const connection = new Connection(
    RPC_URL,
    "confirmed"
  );

  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: admin.publicKey,
      toPubkey: voterWallet,
      lamports: VOTER_AIRDROP_LAMPORTS,
    })
  );

  return await sendAndConfirmTransaction(
    connection,
    tx,
    [admin],
    { commitment: "confirmed" }
  );
}

/* =========================================================
   CITIZEN-ID CLAIM (แทนตาราง verified_voters ใน Supabase)

   กัน "บัตร 1 ใบ ยืนยันได้ 1 ครั้งต่อ election" โดยไม่ใช้ฐานข้อมูล:
   สร้างบัญชี system ว่างๆ บน Solana ที่ address ถูกคำนวณแบบ deterministic
   จาก (admin + HMAC ของเลขบัตร + election id) ด้วย createAccountWithSeed
   - ถ้าบัญชีมีอยู่แล้ว = บัตรนี้เคยยืนยันแล้ว (สร้างซ้ำไม่ได้ เป็น atomic)
   - address มาจาก HMAC ที่มี pepper ลับ จึงย้อนกลับเป็นเลขบัตรไม่ได้
   - ไม่มี wallet ของผู้โหวตอยู่ในธุรกรรมนี้
   - ถ้าขั้นต่อไปล้มเหลว สามารถ release เพื่อคืน SOL และเปิดให้ลองใหม่ได้
========================================================= */

export type CitizenClaim = {
  address: PublicKey;
  seed: string;
};

async function deriveCitizenClaim(
  electionId: number | bigint,
  citizenIdHash: string
): Promise<CitizenClaim> {
  const admin = loadAdminKeypair();

  // seed ต้องยาวไม่เกิน 32 ไบต์ => ใช้ hex 32 ตัวอักษร (128 บิต)
  const seed = createHash("sha256")
    .update(
      `blockvote-claim:${electionId.toString()}:${citizenIdHash}`
    )
    .digest("hex")
    .slice(0, 32);

  return {
    seed,
    address: await PublicKey.createWithSeed(
      admin.publicKey,
      seed,
      SystemProgram.programId
    ),
  };
}

export type ClaimResult =
  | { status: "claimed"; claim: CitizenClaim }
  | { status: "duplicate" };

export async function claimCitizenOnChain(
  electionId: number | bigint,
  citizenIdHash: string
): Promise<ClaimResult> {
  const admin = loadAdminKeypair();

  const connection = new Connection(
    RPC_URL,
    "confirmed"
  );

  const claim = await deriveCitizenClaim(
    electionId,
    citizenIdHash
  );

  const existing =
    await connection.getAccountInfo(
      claim.address
    );

  if (existing) {
    return { status: "duplicate" };
  }

  const lamports =
    await connection.getMinimumBalanceForRentExemption(
      0
    );

  const tx = new Transaction().add(
    SystemProgram.createAccountWithSeed({
      fromPubkey: admin.publicKey,
      newAccountPubkey: claim.address,
      basePubkey: admin.publicKey,
      seed: claim.seed,
      lamports,
      space: 0,
      programId: SystemProgram.programId,
    })
  );

  try {
    await sendAndConfirmTransaction(
      connection,
      tx,
      [admin],
      { commitment: "confirmed" }
    );
  } catch (error) {
    // มีคนสร้างพร้อมกัน (race) => ถือว่าซ้ำ
    const again =
      await connection.getAccountInfo(
        claim.address
      );

    if (again) {
      return { status: "duplicate" };
    }

    throw error;
  }

  return { status: "claimed", claim };
}

/*
 * ยกเลิก claim (ใช้ตอนขั้นตอนถัดไปล้มเหลว) โดยโอน SOL ทั้งหมดกลับ admin
 * บัญชีจะถูกลบ ผู้ใช้ยืนยันใหม่ได้
 */
export async function releaseCitizenClaim(
  claim: CitizenClaim
): Promise<void> {
  const admin = loadAdminKeypair();

  const connection = new Connection(
    RPC_URL,
    "confirmed"
  );

  const info = await connection.getAccountInfo(
    claim.address
  );

  if (!info) {
    return;
  }

  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: claim.address,
      basePubkey: admin.publicKey,
      toPubkey: admin.publicKey,
      lamports: info.lamports,
      seed: claim.seed,
      programId: SystemProgram.programId,
    })
  );

  await sendAndConfirmTransaction(
    connection,
    tx,
    [admin],
    { commitment: "confirmed" }
  );
}

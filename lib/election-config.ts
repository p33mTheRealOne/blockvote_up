import { promises as fs } from "fs";
import path from "path";

import { DEFAULT_ELECTION_ID } from "@/lib/election";

/*
 * Server-only: อ่าน/เขียน election_id ที่เปิดใช้งานทั้งเว็บ (ไม่ใช้ฐานข้อมูล)
 *
 * ลำดับการหาค่า
 *   1) ไฟล์ <DATA_DIR>/active-election.json  (ที่ admin ตั้งจากหน้า /admin)
 *   2) env ACTIVE_ELECTION_ID
 *   3) DEFAULT_ELECTION_ID ใน lib/election.ts
 *
 * หมายเหตุ: การเขียนไฟล์ใช้ได้บนเซิร์ฟเวอร์ที่ดิสก์ถาวร (VPS, Docker + volume,
 * npm run dev/start) แต่บน serverless (เช่น Vercel) ดิสก์เขียนไม่ได้
 * ให้เปลี่ยน election ผ่าน env ACTIVE_ELECTION_ID แล้ว redeploy แทน
 */

const DATA_DIR =
  process.env.DATA_DIR ||
  path.join(process.cwd(), ".data");

const FILE_PATH = path.join(
  DATA_DIR,
  "active-election.json"
);

type StoredValue = {
  electionId: number;
  // เวลา (ms) ของคำขอที่ admin เซ็นไว้ ใช้กัน replay
  ts: number;
};

export type ActiveElection = {
  electionId: number;
  source: "file" | "env" | "default";
  ts: number | null;
};

function parseStored(
  raw: unknown
): StoredValue | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }

  const { electionId, ts } = raw as Record<
    string,
    unknown
  >;

  if (
    typeof electionId !== "number" ||
    !Number.isSafeInteger(electionId) ||
    electionId < 0
  ) {
    return null;
  }

  return {
    electionId,
    ts: typeof ts === "number" ? ts : 0,
  };
}

async function readFileValue(): Promise<StoredValue | null> {
  try {
    const text = await fs.readFile(
      FILE_PATH,
      "utf8"
    );

    return parseStored(JSON.parse(text));
  } catch (error) {
    // ยังไม่มีไฟล์ = ยังไม่เคยตั้งค่า
    if (
      (error as NodeJS.ErrnoException).code ===
      "ENOENT"
    ) {
      return null;
    }

    throw new Error(
      `อ่านไฟล์ตั้งค่า election ไม่สำเร็จ: ${
        error instanceof Error
          ? error.message
          : String(error)
      }`
    );
  }
}

function readEnvValue(): number | null {
  const raw = process.env.ACTIVE_ELECTION_ID?.trim();

  if (!raw || !/^\d+$/.test(raw)) {
    return null;
  }

  const id = Number(raw);

  return Number.isSafeInteger(id) ? id : null;
}

export async function getActiveElection(): Promise<ActiveElection> {
  const stored = await readFileValue();

  if (stored) {
    return {
      electionId: stored.electionId,
      source: "file",
      ts: stored.ts,
    };
  }

  const fromEnv = readEnvValue();

  if (fromEnv !== null) {
    return {
      electionId: fromEnv,
      source: "env",
      ts: null,
    };
  }

  return {
    electionId: DEFAULT_ELECTION_ID,
    source: "default",
    ts: null,
  };
}

export async function getActiveElectionId(): Promise<number> {
  return (await getActiveElection()).electionId;
}

/*
 * ตั้ง election ที่เปิดใช้งาน
 * ts ต้องใหม่กว่าค่าที่เคยบันทึก (กันการ replay คำขอเก่า)
 */
export async function setActiveElectionId(
  electionId: number,
  ts: number
): Promise<void> {
  const previous = await readFileValue();

  if (previous && ts <= previous.ts) {
    throw new Error(
      "คำขอนี้เก่ากว่าการตั้งค่าล่าสุด กรุณาลองใหม่"
    );
  }

  const value: StoredValue = {
    electionId,
    ts,
  };

  try {
    await fs.mkdir(DATA_DIR, {
      recursive: true,
    });

    // เขียนไฟล์ชั่วคราวแล้ว rename เพื่อไม่ให้ไฟล์เสียถ้าโปรเซสดับกลางคัน
    const tmp = `${FILE_PATH}.${process.pid}.tmp`;

    await fs.writeFile(
      tmp,
      JSON.stringify(value),
      "utf8"
    );

    await fs.rename(tmp, FILE_PATH);
  } catch (error) {
    console.error(
      "write active election failed:",
      error
    );

    throw new Error(
      "บันทึกไฟล์ตั้งค่าไม่ได้ (เซิร์ฟเวอร์อาจเป็นแบบ read-only เช่น Vercel) " +
        "ให้ตั้งค่า env ACTIVE_ELECTION_ID=" +
        electionId +
        " แล้ว redeploy แทน"
    );
  }
}

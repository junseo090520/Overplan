const pool = require("../config/db");

class EventError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

// 화면의 일정 종류 → DB의 category
const TYPE_TO_DB = {
    exam: "EXAM",
    school: "SCHOOL",
    assessment: "PERFORMANCE",
    assignment: "PERSONAL",
    other: "OTHER"
};

// DB의 category → 화면의 일정 종류
const DB_TO_TYPE = {
    EXAM: "exam",
    SCHOOL: "school",
    PERFORMANCE: "assessment",
    PERSONAL: "assignment",
    OTHER: "other"
};

// assessments에도 저장하는 category (category 값이 assessment_type 값과 같음)
const ASSESSMENT_CATEGORIES = new Set(["EXAM", "PERFORMANCE"]);

function toClientType(category) {
    return DB_TO_TYPE[category] || "other";
}

const DATE_RULE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RULE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_RANGE_DAYS = 90;
const UPCOMING_LIMIT = 10;
const ALL_EVENTS_LIMIT = 500;
const MAX_DESCRIPTION_LENGTH = 500;

// 일정 조회 공통 SQL
// - user_event_status: 내 완료 여부 (행이 없으면 미완료)
// - assessments → user_subjects → subjects: 시험/수행평가의 과목 이름
const SELECT_COLUMNS = `
    e.id, e.title, e.category, e.description,
    COALESCE(s.is_done, 0) AS is_done,
    sub.id AS subject_id,
    sub.name AS subject_name,
    DATE_FORMAT(e.start_at, '%Y-%m-%d') AS date,
    DATE_FORMAT(e.start_at, '%H:%i') AS time,
    DATE_FORMAT(e.end_at, '%H:%i') AS end_time`;

const FROM_EVENTS = `
    FROM calendar_events e
    LEFT JOIN user_event_status s
           ON s.event_id = e.id AND s.user_id = e.user_id
    LEFT JOIN assessments a ON a.id = e.assessment_id
    LEFT JOIN user_subjects us ON us.id = a.user_subject_id
    LEFT JOIN subjects sub ON sub.id = us.subject_id`;

function toClientEvent(row) {
    return {
        id: row.id,
        title: row.title,
        type: toClientType(row.category),
        date: row.date,
        time: row.time,
        endTime: row.end_time || null,
        content: row.description || "",
        isDone: Boolean(row.is_done),
        subject: row.subject_name || null,
        subjectId: row.subject_id || null
    };
}

// 'YYYY-MM-DD'가 실제로 존재하는 날짜인지 확인 (예: 2026-02-31은 null)
function parseDate(value) {
    if (typeof value !== "string" || !DATE_RULE.test(value)) return null;

    const [y, m, d] = value.split("-").map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));

    const valid =
        date.getUTCFullYear() === y &&
        date.getUTCMonth() === m - 1 &&
        date.getUTCDate() === d;

    return valid ? date : null;
}

// URL로 받은 일정 id 확인
function parseId(id) {
    const eventId = Number(id);

    if (!Number.isInteger(eventId) || eventId <= 0) {
        throw new EventError(400, "올바른 일정이 아닙니다.");
    }
    return eventId;
}

// 일정 추가/수정에서 공통으로 쓰는 입력 검증 (통과하면 정리된 값을 돌려줌)
function validateEventInput({ title, type, description, date, time, endTime, subjectId }) {
    const cleanTitle = typeof title === "string" ? title.trim() : "";

    if (cleanTitle.length === 0 || cleanTitle.length > 100) {
        throw new EventError(400, "일정 이름은 1~100자로 입력해주세요.");
    }

    const mapped = TYPE_TO_DB[type];
    if (!mapped) {
        throw new EventError(400, "올바른 일정 종류가 아닙니다.");
    }

    const cleanDescription = typeof description === "string" ? description.trim() : "";
    if (cleanDescription.length > MAX_DESCRIPTION_LENGTH) {
        throw new EventError(400, `세부내용은 ${MAX_DESCRIPTION_LENGTH}자 이내로 입력해주세요.`);
    }

    if (!parseDate(date)) {
        throw new EventError(400, "날짜가 올바르지 않습니다.");
    }

    if (typeof time !== "string" || !TIME_RULE.test(time)) {
        throw new EventError(400, "시간은 09:00 형식으로 입력해주세요.");
    }

    // 종료 시간은 없어도 되고, 있으면 시작 시간보다 늦어야 함 (같은 날 기준)
    let endAt = null;
    let cleanEndTime = null;

    if (endTime !== undefined && endTime !== null && endTime !== "") {
        if (typeof endTime !== "string" || !TIME_RULE.test(endTime)) {
            throw new EventError(400, "종료 시간은 10:30 형식으로 입력해주세요.");
        }
        if (endTime <= time) {
            throw new EventError(400, "종료 시간은 시작 시간보다 늦어야 합니다.");
        }
        cleanEndTime = endTime;
        endAt = `${date} ${endTime}:00`;
    }

    // 과목은 선택 사항 (시험/수행평가일 때만 의미가 있음)
    let cleanSubjectId = null;

    if (subjectId !== undefined && subjectId !== null && subjectId !== "") {
        const parsed = Number(subjectId);

        if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new EventError(400, "올바른 과목이 아닙니다.");
        }
        cleanSubjectId = parsed;
    }

    return {
        title: cleanTitle,
        type,
        mapped,
        description: cleanDescription,
        date,
        time,
        endTime: cleanEndTime,
        startAt: `${date} ${time}:00`,
        endAt,
        subjectId: cleanSubjectId
    };
}

// 트랜잭션 안에서 작업 실행 (실패하면 전부 되돌림)
async function withTransaction(work) {
    const conn = await pool.getConnection();

    try {
        await conn.beginTransaction();
        const result = await work(conn);
        await conn.commit();
        return result;
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
}

// 내 일정 하나를 화면용 형태로 조회 (없으면 null)
async function getEventById(userId, eventId) {
    const [rows] = await pool.query(
        `SELECT ${SELECT_COLUMNS}
           ${FROM_EVENTS}
          WHERE e.id = ? AND e.user_id = ?`,
        [eventId, userId]
    );

    return rows.length > 0 ? toClientEvent(rows[0]) : null;
}

// 내 과목 목록(user_subjects)에 과목을 등록하고(이미 있으면 그대로) 그 id를 돌려줌
async function ensureUserSubject(conn, userId, subjectId) {
    const [subjects] = await conn.query(
        "SELECT id FROM subjects WHERE id = ?",
        [subjectId]
    );
    if (subjects.length === 0) {
        throw new EventError(400, "올바른 과목이 아닙니다.");
    }

    await conn.query(
        "INSERT IGNORE INTO user_subjects (user_id, subject_id) VALUES (?, ?)",
        [userId, subjectId]
    );

    const [rows] = await conn.query(
        "SELECT id FROM user_subjects WHERE user_id = ? AND subject_id = ?",
        [userId, subjectId]
    );

    return rows[0].id;
}

async function insertAssessment(conn, userId, event) {
    const userSubjectId = await ensureUserSubject(conn, userId, event.subjectId);

    const [result] = await conn.query(
        `INSERT INTO assessments
                (user_subject_id, title, assessment_type, description, due_at)
        VALUES (?, ?, ?, ?, ?)`,
        [
            userSubjectId,
            event.title,
            event.mapped,                 // 'EXAM' | 'PERFORMANCE'
            event.description || null,
            event.startAt
        ]
    );

    return result.insertId;
}

// 과목(subjectId)을 보냈으면 과목도 바꾸고, 안 보냈으면 기존 과목을 유지
async function updateAssessment(conn, userId, assessmentId, event) {
    let userSubjectId = null;

    if (event.subjectId) {
        userSubjectId = await ensureUserSubject(conn, userId, event.subjectId);
    }

    await conn.query(
        `UPDATE assessments
            SET title = ?, assessment_type = ?, description = ?, due_at = ?,
                user_subject_id = COALESCE(?, user_subject_id)
          WHERE id = ?`,
        [
            event.title,
            event.mapped,
            event.description || null,
            event.startAt,
            userSubjectId,
            assessmentId
        ]
    );
}

// 과목 목록 (일정 추가할 때 과목 선택용)
async function listSubjects() {
    const [rows] = await pool.query("SELECT id, name FROM subjects ORDER BY id");

    return rows;
}

// 기간(from ~ to, 날짜 포함) 안의 내 일정 조회
async function listEvents(userId, from, to) {
    const fromDate = parseDate(from);
    const toDate = parseDate(to);

    if (!fromDate || !toDate) {
        throw new EventError(400, "조회할 날짜 범위가 올바르지 않습니다.");
    }

    const days = (toDate - fromDate) / 86400000;
    if (days < 0 || days > MAX_RANGE_DAYS) {
        throw new EventError(400, "조회 기간이 올바르지 않습니다.");
    }

    const [rows] = await pool.query(
        `SELECT ${SELECT_COLUMNS}
           ${FROM_EVENTS}
          WHERE e.user_id = ?
            AND e.start_at >= ?
            AND e.start_at < DATE_ADD(?, INTERVAL 1 DAY)
          ORDER BY e.start_at, e.id`,
        [userId, `${from} 00:00:00`, `${to} 00:00:00`]
    );

    return rows.map(toClientEvent);
}

// 일정 관리 페이지용: 내 모든 일정을 날짜순으로 (최대 500개)
async function listAllEvents(userId) {
    const [rows] = await pool.query(
        `SELECT ${SELECT_COLUMNS}
           ${FROM_EVENTS}
          WHERE e.user_id = ?
          ORDER BY e.start_at, e.id
          LIMIT ${ALL_EVENTS_LIMIT}`,
        [userId]
    );

    return rows.map(toClientEvent);
}

// 기준 날짜(after) 다음 날부터 가장 가까운 날의 미완료 일정들
async function listUpcoming(userId, after) {
    if (!parseDate(after)) {
        throw new EventError(400, "기준 날짜가 올바르지 않습니다.");
    }

    const [[next]] = await pool.query(
        `SELECT DATE_FORMAT(MIN(e.start_at), '%Y-%m-%d') AS next_date
           FROM calendar_events e
           LEFT JOIN user_event_status s
                  ON s.event_id = e.id AND s.user_id = e.user_id
          WHERE e.user_id = ?
            AND COALESCE(s.is_done, 0) = 0
            AND e.start_at >= DATE_ADD(?, INTERVAL 1 DAY)`,
        [userId, `${after} 00:00:00`]
    );

    if (!next || !next.next_date) {
        return [];
    }

    const dayStart = `${next.next_date} 00:00:00`;

    const [rows] = await pool.query(
        `SELECT ${SELECT_COLUMNS}
           ${FROM_EVENTS}
          WHERE e.user_id = ?
            AND COALESCE(s.is_done, 0) = 0
            AND e.start_at >= ?
            AND e.start_at < DATE_ADD(?, INTERVAL 1 DAY)
          ORDER BY e.start_at, e.id
          LIMIT ${UPCOMING_LIMIT}`,
        [userId, dayStart, dayStart]
    );

    return rows.map(toClientEvent);
}

// 일정 추가
// 시험/수행평가이고 과목을 골랐으면 assessments에도 함께 저장 (한 트랜잭션)
async function createEvent(userId, input) {
    const event = validateEventInput(input);

    const eventId = await withTransaction(async (conn) => {
        let assessmentId = null;

        if (ASSESSMENT_CATEGORIES.has(event.mapped) && event.subjectId) {
            assessmentId = await insertAssessment(conn, userId, event);
        }

        // 이 앱의 일정은 모두 사용자가 직접 입력한 개인 일정이라 event_type은 PERSONAL
        // (학사일정은 NEIS에서 실시간으로 가져오며 DB에 저장하지 않음)
        const [result] = await conn.query(
            `INSERT INTO calendar_events
                    (event_type, category, user_id, assessment_id,
                     title, description, start_at, end_at)
            VALUES ('PERSONAL', ?, ?, ?, ?, ?, ?, ?)`,
            [
                event.mapped,
                userId,
                assessmentId,
                event.title,
                event.description || null,
                event.startAt,
                event.endAt
            ]
        );

        return result.insertId;
    });

    return getEventById(userId, eventId);
}

// 일정 수정 (내 일정만 가능, 완료 여부는 그대로 유지)
async function updateEvent(userId, id, input) {
    const eventId = parseId(id);
    const event = validateEventInput(input);

    await withTransaction(async (conn) => {
        const [rows] = await conn.query(
            `SELECT assessment_id
               FROM calendar_events
              WHERE id = ? AND user_id = ?
                FOR UPDATE`,
            [eventId, userId]
        );
        if (rows.length === 0) {
            throw new EventError(404, "일정을 찾을 수 없습니다.");
        }

        let assessmentId = rows[0].assessment_id;

        if (ASSESSMENT_CATEGORIES.has(event.mapped)) {
            if (assessmentId) {
                await updateAssessment(conn, userId, assessmentId, event);
            } else if (event.subjectId) {
                assessmentId = await insertAssessment(conn, userId, event);
            }
        } else if (assessmentId) {
            // 시험/수행평가가 아닌 종류로 바뀜 → 평가 삭제
            // (평가를 지우면 일정도 같이 지워지므로, 먼저 일정과의 연결을 끊음)
            await conn.query(
                "UPDATE calendar_events SET assessment_id = NULL WHERE id = ?",
                [eventId]
            );
            await conn.query("DELETE FROM assessments WHERE id = ?", [assessmentId]);
            assessmentId = null;
        }

        await conn.query(
            `UPDATE calendar_events
                SET title = ?, category = ?, description = ?,
                    start_at = ?, end_at = ?, assessment_id = ?
              WHERE id = ? AND user_id = ?`,
            [
                event.title,
                event.mapped,
                event.description || null,
                event.startAt,
                event.endAt,
                assessmentId,
                eventId,
                userId
            ]
        );
    });

    // 완료 여부까지 포함한 최신 상태를 다시 읽어서 돌려줌
    return getEventById(userId, eventId);
}

// 완료 여부 변경 (내 일정만 가능)
// user_event_status에 (사용자, 일정) 행을 저장하고, 이미 있으면 값만 바꿈
async function setDone(userId, id, done) {
    const eventId = parseId(id);

    if (typeof done !== "boolean") {
        throw new EventError(400, "완료 여부가 올바르지 않습니다.");
    }

    const [rows] = await pool.query(
        "SELECT id FROM calendar_events WHERE id = ? AND user_id = ?",
        [eventId, userId]
    );
    if (rows.length === 0) {
        throw new EventError(404, "일정을 찾을 수 없습니다.");
    }

    const flag = done ? 1 : 0;

    await pool.query(
        `INSERT INTO user_event_status (user_id, event_id, is_done, completed_at)
         VALUES (?, ?, ?, IF(?, NOW(), NULL))
         ON DUPLICATE KEY UPDATE
                is_done = VALUES(is_done),
                completed_at = VALUES(completed_at)`,
        [userId, eventId, flag, flag]
    );
}

// 일정 삭제 (내 일정만 가능)
// 연결된 시험/수행평가(assessments)가 있으면 같이 삭제
async function deleteEvent(userId, id) {
    const eventId = parseId(id);

    await withTransaction(async (conn) => {
        const [rows] = await conn.query(
            `SELECT assessment_id
               FROM calendar_events
              WHERE id = ? AND user_id = ?
                FOR UPDATE`,
            [eventId, userId]
        );
        if (rows.length === 0) {
            throw new EventError(404, "일정을 찾을 수 없습니다.");
        }

        // 일정을 먼저 지워야 함 (user_event_status는 CASCADE로 같이 삭제됨)
        await conn.query(
            "DELETE FROM calendar_events WHERE id = ? AND user_id = ?",
            [eventId, userId]
        );

        if (rows[0].assessment_id) {
            await conn.query(
                "DELETE FROM assessments WHERE id = ?",
                [rows[0].assessment_id]
            );
        }
    });
}

// 내 일정 통계 (마이페이지용)
// users, schools, calendar_events, user_event_status를 한 번에 JOIN
async function getStats(userId) {
    const [rows] = await pool.query(
        `SELECT u.name,
                sc.name AS school_name,
                COUNT(e.id) AS total,
                COALESCE(SUM(s.is_done), 0) AS done
           FROM users u
           LEFT JOIN calendar_events e ON e.user_id = u.id
           LEFT JOIN user_event_status s
                  ON s.event_id = e.id AND s.user_id = u.id
          WHERE u.id = ?
          GROUP BY u.id, u.name, sc.name`,
        [userId]
    );

    if (rows.length === 0) {
        throw new EventError(404, "사용자를 찾을 수 없습니다.");
    }

    const row = rows[0];

    return {
        name: row.name,
        total: Number(row.total),
        done: Number(row.done)
    };
}

module.exports = {
    getStats,
    listEvents,
    listUpcoming,
    listAllEvents,
    listSubjects,
    createEvent,
    updateEvent,
    setDone,
    deleteEvent,
    EventError
};
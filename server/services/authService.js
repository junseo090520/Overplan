const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const pool = require("../config/db");

// 로그인 ID 규칙: 영문/숫자/_ 4~30자
const ID_RULE = /^[a-zA-Z0-9_]{4,30}$/;

// NEIS 코드 형식: 교육청 코드(예: B10), 학교 코드(7자리 숫자)
const OFFICE_CODE_RULE = /^[A-Z]\d{2}$/;
const SCHOOL_CODE_RULE = /^\d{7}$/;

class AuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// 학교 정보 검증 (회원가입, 학교 수정에서 공통 사용)
function validateSchool({ officeCode, schoolCode, schoolName }) {
  if (
    !OFFICE_CODE_RULE.test(officeCode || "") ||
    !SCHOOL_CODE_RULE.test(schoolCode || "") ||
    typeof schoolName !== "string" ||
    schoolName.length === 0 ||
    schoolName.length > 100
  ) {
    throw new AuthError(400, "학교를 선택해주세요.");
  }
}

// schools 테이블에 학교를 저장하고 schools.id를 돌려줌
// 이미 있는 학교면 이름만 최신으로 갱신하고 기존 id를 돌려줌
async function upsertSchool({ officeCode, schoolCode, schoolName }) {
  const [result] = await pool.query(
    `INSERT INTO schools (office_code, school_code, name)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE name = VALUES(name), id = LAST_INSERT_ID(id)`,
     //ON DUPLICATE KEY UPDATE 중복 키가 발생하면 새 행을 추가하는 대신 기존 행을 수정함.
     //기존 학교의 이름을 전달받은 최신 학교 이름으로 변경함.
     //기존 학교의 ID를 반환 결과의 insertId에 담도록 설정함.
    [officeCode, schoolCode, schoolName]
  );
  return result.insertId;
}

// users + schools 를 합쳐서 가져오는 공통 쿼리 (학교 미선택이면 학교 값은 NULL)
const USER_WITH_SCHOOL = `
  SELECT u.id, u.name, u.password,
         s.office_code, s.school_code, s.name AS school_name
    FROM users u
    LEFT JOIN schools s ON s.id = u.school_id`;

// 토큰에 학교 정보를 같이 담아두면 매 요청마다 DB를 조회하지 않아도 됨
function createToken(user) {
  return jwt.sign(
    {
      id: user.id,
      name: user.name,
      officeCode: user.office_code,
      schoolCode: user.school_code,
      schoolName: user.school_name,
    },
    process.env.JWT_SECRET,
    { expiresIn: "1h" }
  );
}

async function signup({ name, password, officeCode, schoolCode, schoolName }) {
  if (!ID_RULE.test(name || "")) {
    throw new AuthError(400, "아이디는 영문/숫자/_ 4~30자여야 합니다.");
  }
  if (typeof password !== "string" || password.length < 8) {
    throw new AuthError(400, "비밀번호는 8자 이상이어야 합니다.");
  }
  validateSchool({ officeCode, schoolCode, schoolName });

  const hash = await bcrypt.hash(password, 12);
  const schoolId = await upsertSchool({ officeCode, schoolCode, schoolName });

  try {
    await pool.query(
      "INSERT INTO users (name, password, school_id) VALUES (?, ?, ?)",
      [name, hash, schoolId]
    );
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      throw new AuthError(409, "이미 사용 중인 아이디입니다.");
    }
    throw err;
  }
}

async function login({ name, password }) {
  // 아이디/비밀번호 중 무엇이 틀렸는지 알려주지 않기 위해 같은 에러를 사용
  const invalid = () => new AuthError(401, "아이디 또는 비밀번호가 올바르지 않습니다.");

  if (typeof name !== "string" || typeof password !== "string") throw invalid();

  const [rows] = await pool.query(`${USER_WITH_SCHOOL} WHERE u.name = ?`, [name]);
  const user = rows[0];
  if (!user) throw invalid();

  const ok = await bcrypt.compare(password, user.password); //입력한 비밀번호와 db 해시값과 비교
  if (!ok) throw invalid();

  return { token: createToken(user), name: user.name, schoolName: user.school_name };
}

// 학교 수정: users.school_id를 바꾸고, 토큰에 담긴 학교 정보도 새로 발급
async function changeSchool(userId, school) {
  validateSchool(school || {});

  const schoolId = await upsertSchool(school);

  const [result] = await pool.query(
    "UPDATE users SET school_id = ? WHERE id = ?",
    [schoolId, userId]
  );
  if (result.affectedRows === 0) { // 쿼리에 영향을 받은
    throw new AuthError(404, "사용자를 찾을 수 없습니다.");
  }

  const [rows] = await pool.query(`${USER_WITH_SCHOOL} WHERE u.id = ?`, [userId]);
  const user = rows[0];

  return { token: createToken(user), schoolName: user.school_name };
}

// 회원 탈퇴: 비밀번호를 다시 확인한 뒤 계정 삭제
// calendar_events는 외래키 ON DELETE CASCADE 로 함께 삭제됨
async function withdraw(userId, password) {
  if (typeof password !== "string" || password.length === 0) {
    throw new AuthError(400, "비밀번호를 입력해주세요.");
  }

  const [rows] = await pool.query("SELECT password FROM users WHERE id = ?", [userId]);
  const user = rows[0];
  if (!user) {
    throw new AuthError(404, "사용자를 찾을 수 없습니다.");
  }

  const ok = await bcrypt.compare(password, user.password);
  if (!ok) {
    throw new AuthError(403, "비밀번호가 올바르지 않습니다.");
  }

  await pool.query("DELETE FROM users WHERE id = ?", [userId]);
}

module.exports = { signup, login, changeSchool, withdraw, AuthError }; // 함수 내보내기 다른 파일에서도 쓸 ㅜㅅ 있도록
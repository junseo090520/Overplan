USE overplan;

-- 학교 (외부 학교 API에서 가져온 정보를 한 번만 저장)
CREATE TABLE schools (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  office_code VARCHAR(10)  NOT NULL,              -- 교육청 코드
  school_code VARCHAR(20)  NOT NULL,              -- 학교 코드
  name        VARCHAR(100) NOT NULL,              -- 학교 이름
  UNIQUE KEY uq_schools_code (office_code, school_code)
);

-- 사용자
CREATE TABLE users (
  id         BIGINT AUTO_INCREMENT PRIMARY KEY,
  name       VARCHAR(30)  NOT NULL,               -- 로그인 아이디
  password   VARCHAR(255) NOT NULL,               -- 해시된 비밀번호
  school_id  BIGINT       NULL,                   -- 선택한 학교 (FK)
  created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_users_name (name),
  CONSTRAINT fk_users_school FOREIGN KEY (school_id)
    REFERENCES schools(id) ON DELETE SET NULL
);

-- 일정
CREATE TABLE calendar_events (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id     BIGINT       NOT NULL,
  title       VARCHAR(100) NOT NULL,
  category    ENUM('EXAM','SCHOOL','PERFORMANCE','PERSONAL','OTHER') NOT NULL,
  description TEXT         NULL,
  start_at    DATETIME     NOT NULL,
  end_at      DATETIME     NULL,
  is_done     TINYINT(1)   NOT NULL DEFAULT 0,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_events_user FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_events_user_start (user_id, start_at)
);
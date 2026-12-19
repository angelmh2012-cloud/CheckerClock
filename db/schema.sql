-- =====================================================================
-- CheckerClock - Esquema MariaDB (compatible con MariaDB 10.4+ / XAMPP)
-- Importar con phpMyAdmin o:  mysql -u root -p < db/schema.sql
-- Todas las fechas/horas de checadas se guardan en UTC.
-- =====================================================================

CREATE DATABASE IF NOT EXISTS checkerclock
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE checkerclock;

-- ---------------------------------------------------------------------
-- Configuración general (clave/valor)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS settings (
  `key`   VARCHAR(64)  NOT NULL PRIMARY KEY,
  `value` VARCHAR(255) NOT NULL,
  description VARCHAR(255) NULL
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Usuarios del panel de administración
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admins (
  id            INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  username      VARCHAR(50)  NOT NULL UNIQUE,
  password_hash VARCHAR(100) NOT NULL,
  full_name     VARCHAR(120) NOT NULL,
  role          ENUM('admin','viewer') NOT NULL DEFAULT 'admin',
  active        TINYINT(1)   NOT NULL DEFAULT 1,
  created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Personas (empleados)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS employees (
  id            INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  employee_code VARCHAR(30)  NOT NULL UNIQUE,
  curp          CHAR(18)     NOT NULL UNIQUE,
  full_name     VARCHAR(150) NOT NULL,
  department    VARCHAR(100) NULL,
  hired_on      DATE         NULL,
  active        TINYINT(1)   NOT NULL DEFAULT 1,
  created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_employees_active (active)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Horarios. Un horario define si hay comida y su duración.
-- shift_type determina el límite diario de la jornada (LFT art. 60-61):
--   diurna 8 h, mixta 7.5 h, nocturna 7 h.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS schedules (
  id                INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name              VARCHAR(100) NOT NULL UNIQUE,
  shift_type        ENUM('diurna','mixta','nocturna') NOT NULL DEFAULT 'diurna',
  has_meal          TINYINT(1)   NOT NULL DEFAULT 0,
  meal_minutes      SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  meal_paid         TINYINT(1)   NOT NULL DEFAULT 0
                    COMMENT '1 = la comida cuenta como tiempo trabajado (p. ej. no puede salir del centro de trabajo, LFT art. 63)',
  tolerance_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 10,
  active            TINYINT(1)   NOT NULL DEFAULT 1
) ENGINE=InnoDB;

-- Días de trabajo de cada horario. weekday: 1=lunes ... 7=domingo.
-- Si end_time <= start_time el turno cruza la medianoche (turno nocturno).
-- Un día sin fila es día de descanso.
CREATE TABLE IF NOT EXISTS schedule_days (
  id          INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  schedule_id INT UNSIGNED NOT NULL,
  weekday     TINYINT UNSIGNED NOT NULL,
  start_time  TIME NOT NULL,
  end_time    TIME NOT NULL,
  UNIQUE KEY uq_schedule_day (schedule_id, weekday),
  CONSTRAINT fk_sd_schedule FOREIGN KEY (schedule_id) REFERENCES schedules(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- Asignación de horarios a personas, con vigencia (permite varios horarios en el tiempo).
CREATE TABLE IF NOT EXISTS employee_schedules (
  id          INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  employee_id INT UNSIGNED NOT NULL,
  schedule_id INT UNSIGNED NOT NULL,
  valid_from  DATE NOT NULL,
  valid_to    DATE NULL,
  INDEX idx_es_employee (employee_id, valid_from),
  CONSTRAINT fk_es_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
  CONSTRAINT fk_es_schedule FOREIGN KEY (schedule_id) REFERENCES schedules(id)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Checadas. Nunca se borran: una checada errónea se ANULA (voided) con motivo.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS punches (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  employee_id     INT UNSIGNED NOT NULL,
  punch_type      ENUM('ENTRADA','SALIDA_COMIDA','REGRESO_COMIDA','SALIDA') NOT NULL,
  punched_at      DATETIME(3) NOT NULL COMMENT 'UTC',
  source          ENUM('kiosko','manual') NOT NULL DEFAULT 'kiosko',
  photo_requested TINYINT(1) NOT NULL DEFAULT 0,
  photo_path      VARCHAR(255) NULL,
  ip_address      VARCHAR(45) NULL,
  note            VARCHAR(255) NULL,
  created_by      INT UNSIGNED NULL COMMENT 'admin que capturó una checada manual',
  voided          TINYINT(1) NOT NULL DEFAULT 0,
  voided_reason   VARCHAR(255) NULL,
  voided_by       INT UNSIGNED NULL,
  voided_at       DATETIME NULL,
  created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_punches_emp_time (employee_id, punched_at),
  INDEX idx_punches_time (punched_at),
  CONSTRAINT fk_punch_employee FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Parámetros legales por año (reforma LFT, DOF 01-may-2026).
-- Editables por si cambian las disposiciones o se verifica contra el DOF.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS legal_params (
  year                SMALLINT UNSIGNED NOT NULL PRIMARY KEY,
  weekly_max_hours    DECIMAL(4,1) NOT NULL COMMENT 'Jornada ordinaria máxima semanal',
  ot_double_weekly    DECIMAL(4,1) NOT NULL COMMENT 'Horas extra semanales pagadas al doble',
  ot_triple_weekly    DECIMAL(4,1) NOT NULL COMMENT 'Horas extra semanales adicionales pagadas al triple',
  ot_daily_max        DECIMAL(4,1) NOT NULL DEFAULT 4 COMMENT 'Máximo de horas extra por día',
  daily_diurna        DECIMAL(3,1) NOT NULL DEFAULT 8,
  daily_mixta         DECIMAL(3,1) NOT NULL DEFAULT 7.5,
  daily_nocturna      DECIMAL(3,1) NOT NULL DEFAULT 7,
  daily_absolute_max  DECIMAL(4,1) NOT NULL DEFAULT 12 COMMENT 'Jornada + extra no puede exceder',
  note                VARCHAR(255) NULL
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Bitácora de acciones administrativas
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_log (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  admin_id   INT UNSIGNED NULL,
  action     VARCHAR(50)  NOT NULL,
  entity     VARCHAR(50)  NOT NULL,
  entity_id  VARCHAR(50)  NULL,
  detail     TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_audit_time (created_at)
) ENGINE=InnoDB;

-- =====================================================================
-- MÓDULO DE ADMINISTRACIÓN (v2): departamentos, relojes, incidencias,
-- vacaciones, festivos, solicitudes de corrección y cierres de reportes.
-- Todo es idempotente: se puede volver a ejecutar sobre una base existente.
-- =====================================================================

-- Departamentos con jerarquía (padre/hijo), responsable y horario predeterminado
CREATE TABLE IF NOT EXISTS departments (
  id                  INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code                VARCHAR(20)  NOT NULL UNIQUE,
  name                VARCHAR(100) NOT NULL,
  parent_id           INT UNSIGNED NULL,
  manager_employee_id INT UNSIGNED NULL,
  default_schedule_id INT UNSIGNED NULL,
  active              TINYINT(1)   NOT NULL DEFAULT 1,
  created_at          TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_dep_parent (parent_id),
  CONSTRAINT fk_dep_parent   FOREIGN KEY (parent_id) REFERENCES departments(id),
  CONSTRAINT fk_dep_manager  FOREIGN KEY (manager_employee_id) REFERENCES employees(id) ON DELETE SET NULL,
  CONSTRAINT fk_dep_schedule FOREIGN KEY (default_schedule_id) REFERENCES schedules(id) ON DELETE SET NULL
) ENGINE=InnoDB;

-- Datos de la persona que exige el registro electrónico (nombre, CURP, puesto) y su baja
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS department_id INT UNSIGNED NULL,
  ADD COLUMN IF NOT EXISTS job_title VARCHAR(100) NULL,
  ADD COLUMN IF NOT EXISTS ended_on DATE NULL COMMENT 'Fin de la relación laboral (el registro se conserva 1 año más)',
  ADD COLUMN IF NOT EXISTS registry_exempt TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = exceptuada del registro electrónico (p. ej. personal de confianza)',
  ADD COLUMN IF NOT EXISTS registry_exempt_reason VARCHAR(255) NULL,
  ADD COLUMN IF NOT EXISTS pin_hash VARCHAR(100) NULL COMMENT 'PIN para que la persona consulte sus registros',
  ADD COLUMN IF NOT EXISTS pin_failed TINYINT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pin_locked_until DATETIME NULL;
ALTER TABLE employees ADD INDEX IF NOT EXISTS idx_employees_dept (department_id);

-- Usuarios del panel: nuevo rol "manager" (jefe de área) limitado a su departamento
ALTER TABLE admins MODIFY role ENUM('admin','viewer','manager') NOT NULL DEFAULT 'admin';
ALTER TABLE admins ADD COLUMN IF NOT EXISTS department_id INT UNSIGNED NULL;

-- Relojes (puntos de checado): cada tablet/PC con su propia clave
CREATE TABLE IF NOT EXISTS clocks (
  id            INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code          VARCHAR(30)  NOT NULL UNIQUE,
  name          VARCHAR(100) NOT NULL,
  location      VARCHAR(150) NULL,
  department_id INT UNSIGNED NULL,
  token_hash    CHAR(64)     NOT NULL UNIQUE COMMENT 'SHA-256 de la clave del reloj (la clave solo se muestra al crearla)',
  token_hint    VARCHAR(8)   NULL,
  active        TINYINT(1)   NOT NULL DEFAULT 1,
  last_seen_at  DATETIME     NULL,
  last_ip       VARCHAR(45)  NULL,
  created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_clock_dept FOREIGN KEY (department_id) REFERENCES departments(id) ON DELETE SET NULL
) ENGINE=InnoDB;

-- Cada checada guarda en qué reloj se hizo y un sello HMAC para detectar alteraciones en la base
ALTER TABLE punches
  ADD COLUMN IF NOT EXISTS clock_id INT UNSIGNED NULL,
  ADD COLUMN IF NOT EXISTS seal CHAR(64) NULL COMMENT 'HMAC-SHA256 de los datos de la checada';
ALTER TABLE punches ADD INDEX IF NOT EXISTS idx_punches_clock (clock_id);

-- Catálogo de incidencias (vacaciones, permisos, incapacidades, faltas)
CREATE TABLE IF NOT EXISTS incident_types (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code            VARCHAR(10)  NOT NULL UNIQUE,
  name            VARCHAR(80)  NOT NULL,
  category        ENUM('vacaciones','permiso','incapacidad','falta','otro') NOT NULL DEFAULT 'otro',
  paid            TINYINT(1)   NOT NULL DEFAULT 1 COMMENT '1 = con goce de salario a cargo del patrón',
  active          TINYINT(1)   NOT NULL DEFAULT 1
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS incidents (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  employee_id  INT UNSIGNED NOT NULL,
  type_id      INT UNSIGNED NOT NULL,
  start_date   DATE NOT NULL,
  end_date     DATE NOT NULL,
  days         SMALLINT UNSIGNED NOT NULL DEFAULT 1 COMMENT 'Días laborables que cubre (según su horario, sin festivos)',
  status       ENUM('pendiente','aprobada','rechazada','cancelada') NOT NULL DEFAULT 'pendiente',
  reason       VARCHAR(255) NULL,
  reference    VARCHAR(100) NULL COMMENT 'Folio de incapacidad u otro documento de soporte',
  requested_by INT UNSIGNED NULL,
  decided_by   INT UNSIGNED NULL,
  decided_at   DATETIME NULL,
  decision_note VARCHAR(255) NULL,
  created_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_inc_emp (employee_id, start_date),
  INDEX idx_inc_status (status),
  CONSTRAINT fk_inc_emp  FOREIGN KEY (employee_id) REFERENCES employees(id),
  CONSTRAINT fk_inc_type FOREIGN KEY (type_id) REFERENCES incident_types(id)
) ENGINE=InnoDB;

-- Días de descanso obligatorio (LFT art. 74) y otros festivos de la empresa
CREATE TABLE IF NOT EXISTS holidays (
  holiday_date DATE NOT NULL PRIMARY KEY,
  name         VARCHAR(100) NOT NULL,
  source       VARCHAR(80)  NULL,
  active       TINYINT(1)   NOT NULL DEFAULT 1
) ENGINE=InnoDB;

-- Solicitudes de corrección que la persona hace desde el checador (con su PIN)
CREATE TABLE IF NOT EXISTS correction_requests (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  employee_id   INT UNSIGNED NOT NULL,
  work_date     DATE NOT NULL,
  description   VARCHAR(500) NOT NULL,
  status        ENUM('pendiente','atendida','rechazada') NOT NULL DEFAULT 'pendiente',
  requested_at  DATETIME NOT NULL DEFAULT UTC_TIMESTAMP(),
  decided_by    INT UNSIGNED NULL,
  decided_at    DATETIME NULL,
  decision_note VARCHAR(255) NULL,
  INDEX idx_cr_status (status),
  CONSTRAINT fk_cr_emp FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB;

-- Cierres de reportes gerenciales: copia fija del cálculo y de la ley vigente en ese momento.
-- Nunca se editan ni se borran; si hubo un error se ANULAN con motivo y se genera otro.
CREATE TABLE IF NOT EXISTS report_closures (
  id            INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  label         VARCHAR(120) NOT NULL,
  kind          ENUM('semanal','quincenal','mensual','personalizado') NOT NULL DEFAULT 'personalizado',
  from_date     DATE NOT NULL,
  to_date       DATE NOT NULL,
  department_id INT UNSIGNED NULL COMMENT 'NULL = toda la empresa',
  employees_n   INT UNSIGNED NOT NULL DEFAULT 0,
  summary_json  MEDIUMTEXT NOT NULL,
  data_json     LONGTEXT   NOT NULL,
  data_hash     CHAR(64)   NOT NULL COMMENT 'SHA-256 de data_json',
  notes         VARCHAR(255) NULL,
  generated_by  INT UNSIGNED NULL,
  generated_at  DATETIME NOT NULL DEFAULT UTC_TIMESTAMP(),
  voided        TINYINT(1) NOT NULL DEFAULT 0,
  voided_reason VARCHAR(255) NULL,
  voided_by     INT UNSIGNED NULL,
  voided_at     DATETIME NULL,
  INDEX idx_rc_period (from_date, to_date),
  INDEX idx_rc_dept (department_id)
) ENGINE=InnoDB;

-- =====================================================================
-- DATOS INICIALES
-- =====================================================================

INSERT IGNORE INTO settings (`key`, `value`, description) VALUES
  ('photo_probability', '0.15', 'Probabilidad (0 a 1) de pedir foto de verificación en cada checada'),
  ('min_gap_seconds',   '30',   'Segundos mínimos entre dos checadas de la misma persona'),
  ('max_open_hours',    '16',   'Horas tras las cuales una entrada sin salida se considera incompleta'),
  ('auto_deduct_meal',  '1',    '1 = si el horario tiene comida y no se checó, se descuenta la comida programada'),
  ('week_start',        '1',    'Primer día de la semana laboral (1=lunes ... 7=domingo)'),
  ('photo_retention_days', '90','Días que se conservan las fotos de verificación'),
  ('company_name',      'Mi Empresa', 'Nombre mostrado en el checador');

-- Escalera de reducción de jornada (transitorios segundo y cuarto del decreto, DOF 01-may-2026).
-- VERIFICAR contra el texto oficial del DOF antes de usar en nómina.
INSERT IGNORE INTO legal_params
  (year, weekly_max_hours, ot_double_weekly, ot_triple_weekly, ot_daily_max, note) VALUES
  (2026, 48, 9,  4, 4, 'Decreto DOF 01-may-2026: periodo de ajuste'),
  (2027, 46, 9,  4, 4, 'Decreto DOF 01-may-2026'),
  (2028, 44, 10, 4, 4, 'Decreto DOF 01-may-2026'),
  (2029, 42, 11, 4, 4, 'Decreto DOF 01-may-2026'),
  (2030, 40, 12, 4, 4, 'Decreto DOF 01-may-2026: régimen final de 40 horas');

-- Horarios de ejemplo
INSERT IGNORE INTO schedules (id, name, shift_type, has_meal, meal_minutes, meal_paid, tolerance_minutes) VALUES
  (1, 'Oficina L-V 09:00-18:00 (comida 1 h)', 'diurna', 1, 60, 0, 10),
  (2, 'Nocturno L-V 22:00-05:00 (7 h, sin comida)', 'nocturna', 0, 0, 0, 10);

INSERT IGNORE INTO schedule_days (schedule_id, weekday, start_time, end_time) VALUES
  (1, 1, '09:00:00', '18:00:00'), (1, 2, '09:00:00', '18:00:00'), (1, 3, '09:00:00', '18:00:00'),
  (1, 4, '09:00:00', '18:00:00'), (1, 5, '09:00:00', '18:00:00'),
  (2, 1, '22:00:00', '05:00:00'), (2, 2, '22:00:00', '05:00:00'), (2, 3, '22:00:00', '05:00:00'),
  (2, 4, '22:00:00', '05:00:00'), (2, 5, '22:00:00', '05:00:00');

INSERT IGNORE INTO settings (`key`, `value`, description) VALUES
  ('employer_name',     '', 'Nombre o razón social de la persona empleadora (dato del registro electrónico)'),
  ('employer_rfc',      '', 'RFC o registro patronal de la persona empleadora'),
  ('require_clock',     '0', '1 = solo se acepta checar desde relojes registrados (con su clave)'),
  ('correction_days',   '15', 'Días para que la persona pida corregir un registro (art. 132 fr. XXXIV)');

INSERT IGNORE INTO incident_types (code, name, category, paid) VALUES
  ('VAC', 'Vacaciones',                       'vacaciones',  1),
  ('PCG', 'Permiso con goce de sueldo',       'permiso',     1),
  ('PSG', 'Permiso sin goce de sueldo',       'permiso',     0),
  ('INC', 'Incapacidad (IMSS)',               'incapacidad', 0),
  ('FJU', 'Falta justificada',                'falta',       1),
  ('FIN', 'Falta injustificada',              'falta',       0);

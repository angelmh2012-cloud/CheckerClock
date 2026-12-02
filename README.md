# CheckerClock

Reloj checador web hecho con Claude: registra **entrada, salida a comer, regreso de comer y salida**, administra personas y horarios, calcula las horas laboradas (incluso en turnos que cruzan la medianoche) y verifica el cumplimiento de la **jornada de 40 horas** de la reforma a la Ley Federal del Trabajo (DOF 1 de mayo de 2026).

Stack: **Node.js + Express** · **MariaDB** (XAMPP hoy, Ubuntu Server / Proxmox después) · interfaz web sin dependencias de frontend.

## Qué incluye

| Área | Funcionalidad |
|---|---|
| Checador (`/`) | Identificación con **CURP**. El sistema ofrece solo la siguiente checada válida (entrada → salida a comer → regreso → salida). **Verificación con foto aleatoria**: el servidor decide al azar cuándo pedirla; solo se toma la foto (sin IA ni reconocimiento facial). |
| Personas | Alta/edición/desactivación, número de empleado, CURP, departamento, ingreso. Nunca se borran (hay historial). |
| Horarios | Varios horarios, con días y horas por día, tipo de jornada (diurna 8 h / mixta 7.5 h / nocturna 7 h), **comida configurable** (con o sin comida, minutos, pagada o no), tolerancia de entrada y **turnos que cruzan la medianoche**. Asignación a personas con vigencia por fechas. |
| Checadas | Listado con filtros, foto de verificación, **captura manual** y **anulación** (siempre con motivo; nada se borra). |
| Reportes (`/admin`) | Horas por día y por semana, ordinarias, extra (dobles/triples), retardos, domingos, alertas de cumplimiento. Exporta a **Excel** y **CSV**. |
| Jornada legal | Tabla por año (2026–2030) editable: tope semanal, horas extra, límites diarios. |
| Seguridad | Login con bcrypt, roles *administrador* / *solo consulta*, bitácora de acciones, límite de intentos, fotos fuera de la carpeta pública. |

## Cómo se cuentan las horas

- Una **sesión** va de una ENTRADA a su SALIDA, aunque cruce la medianoche. Sus horas se asignan al **día (y semana) de la entrada**: un turno de domingo 22:00 a lunes 05:00 cuenta el domingo.
- **Comida**: se descuenta el tiempo real entre *salida a comer* y *regreso*, salvo que el horario marque la comida como **pagada** (art. 63 LFT: si no puede salir del centro de trabajo). Si el horario tiene comida y la persona no la checó, se descuenta la comida programada (se puede desactivar en *Configuración*).
- **Tiempo extra**: lo que exceda el límite **diario** del turno, más la jornada ordinaria que exceda el **tope semanal** del año.
- **Dobles / triples**: hasta el tope semanal de extra al doble; las siguientes horas hasta el tope de triples; lo que pase de ahí se marca **“No cumple”**.
- Entradas sin salida, salidas sin entrada, comidas incompletas, más de 12 h en un día, 7 días sin descanso y extra en más de 4 días se marcan como alertas.

### Parámetros de la reforma cargados (verificar)

Según el decreto publicado en el DOF el 1 de mayo de 2026 (transitorios segundo y cuarto), leído de fuentes secundarias (Deloitte, ILC Abogados, Sicheca); **el sitio del DOF bloquea la lectura automática, así que no pude contrastar el texto oficial**:

| Año | Jornada semanal máx. | Extra al doble / semana | Extra al triple / semana |
|---|---|---|---|
| 2026 | 48 h | 9 h | 4 h |
| 2027 | 46 h | 9 h | 4 h |
| 2028 | 44 h | 10 h | 4 h |
| 2029 | 42 h | 11 h | 4 h |
| 2030 | 40 h | 12 h | 4 h |

Todo está en la tabla `legal_params` y se edita desde **Administración → Jornada legal**. Revisa estos valores contra el texto oficial del DOF (o con tu abogado laboralista) antes de usarlos en nómina. Este sistema es una herramienta de apoyo, no asesoría legal.

Registro electrónico de asistencia: la fracción XXXIV del art. 132 LFT lo exige, y las disposiciones de la STPS entran en vigor el 1 de enero de 2027 (al 12-nov-2026 aún no estaban publicadas). Cuando se publiquen, confirma que este sistema cubre sus requisitos.

## Instalación con XAMPP (Windows)

1. Instala [Node.js LTS](https://nodejs.org) y XAMPP. En el panel de XAMPP inicia **MySQL** (es MariaDB).
2. En la carpeta del proyecto:
   ```bash
   npm install
   copy .env.example .env      # en Linux/Mac: cp .env.example .env
   ```
3. Edita `.env` (XAMPP usa `root` sin contraseña; para uso real crea un usuario propio, ver abajo). Genera el `JWT_SECRET`:
   ```bash
   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
   ```
4. Crea la base de datos (o importa `db/schema.sql` en phpMyAdmin):
   ```bash
   npm run db:init
   ```
5. Crea tu administrador y arranca:
   ```bash
   npm run create-admin -- admin "Tu Nombre"
   npm start
   ```
6. Abre `http://localhost:3000` (checador) y `http://localhost:3000/admin` (administración).

**Usuario propio de base de datos** (recomendado en lugar de `root`):
```sql
CREATE USER 'checkerclock'@'localhost' IDENTIFIED BY 'una-clave-larga';
CREATE USER 'checkerclock'@'127.0.0.1' IDENTIFIED BY 'una-clave-larga';
GRANT SELECT, INSERT, UPDATE, DELETE ON checkerclock.* TO 'checkerclock'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE ON checkerclock.* TO 'checkerclock'@'127.0.0.1';
```
(Ejecuta `npm run db:init` antes con `root`, porque crear tablas requiere más permisos.)

**Usar el checador desde una tablet/PC de la red:** abre `http://IP-DEL-SERVIDOR:3000` (permite el puerto 3000 en el firewall de Windows). Los navegadores solo dan acceso a la cámara por **HTTPS o localhost**; sin HTTPS el checador usa automáticamente la cámara nativa del dispositivo (`<input capture>`), que también funciona. Con HTTPS (ver abajo) se usa la vista en vivo.

## Migrar a un servidor Ubuntu / Proxmox

1. **Respaldar en XAMPP**: `mysqldump -u root checkerclock > checkerclock.sql` y copia la carpeta `uploads/` (fotos).
2. **En el servidor** (VM o contenedor Ubuntu en Proxmox):
   ```bash
   sudo apt update && sudo apt install -y mariadb-server nginx
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs
   sudo mysql_secure_installation
   ```
3. Crea la base y el usuario, y restaura:
   ```bash
   sudo mysql -e "CREATE DATABASE checkerclock CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
   sudo mysql -e "CREATE USER 'checkerclock'@'localhost' IDENTIFIED BY 'una-clave-larga'; GRANT SELECT,INSERT,UPDATE,DELETE ON checkerclock.* TO 'checkerclock'@'localhost'; FLUSH PRIVILEGES;"
   sudo mysql checkerclock < checkerclock.sql      # o: npm run db:init (BD nueva)
   ```
   Si MariaDB queda en otro servidor, solo cambia `DB_HOST` en `.env`: **la aplicación no necesita ningún otro cambio**.
4. Copia el proyecto a `/opt/checkerclock`, `npm ci --omit=dev`, crea `.env` (con `COOKIE_SECURE=true`, `TRUST_PROXY=true`, `NODE_ENV=production`) y copia `uploads/`.
5. Servicio: `deploy/checkerclock.service` → `/etc/systemd/system/`, luego `sudo systemctl enable --now checkerclock`.
6. HTTPS con nginx: usa `deploy/nginx.conf`; con certificado interno o [Let's Encrypt](https://certbot.eff.org) si tiene dominio.
7. Respaldos: programa `mysqldump` + copia de `uploads/` (cron).

## Variables de entorno

Ver `.env.example`. Las opciones operativas (probabilidad de foto, retención de fotos, tolerancias, inicio de semana, etc.) se cambian desde **Administración → Configuración**.

## Pruebas

```bash
npm test
```
Cubre el cálculo de horas: comida, turnos nocturnos que cruzan la medianoche, domingo→lunes, tope semanal por año (46 h en 2027, 40 h en 2030), extra doble/triple, límite legal, retardos y flujo de checadas. La API y la interfaz se probaron de punta a punta contra MariaDB 10.11 y Chromium (incluida la foto con cámara simulada).

## Limitaciones y consideraciones

- **La CURP no es un secreto.** Cualquiera que la conozca podría checar por otra persona; la foto aleatoria es el contrapeso, pero sin IA la comparación la hace una persona al revisar las fotos en *Checadas*. Para mayor control sube `photo_probability` o considera añadir un PIN.
- **Privacidad (LFPDPPP):** CURP y fotos son datos personales. Publica un aviso de privacidad y define la retención (por defecto 90 días; el sistema borra las fotos vencidas automáticamente). Restringe el acceso a la carpeta `uploads/` y al respaldo.
- La hora de cada checada la pone **el servidor**, no el dispositivo.
- Si hay **checadas en horario de verano/frontera**, define `TZ_NAME` correcto en `.env`.
- Semana que cruza de año: se usa el año del primer día de la semana para elegir el tope legal.

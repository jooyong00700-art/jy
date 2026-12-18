/**
 * ============================================================================
 * 주식회사 윙 (WING) — 근태·월차 관리 Google Apps Script 백엔드
 * ============================================================================
 * 사용할 시트(자동 생성): 직원목록 · 출퇴근기록 · 휴가신청 · 월차부여이력 · 설정
 *
 * ▶ 최초 설정 (구글 시트에서 실행)
 *   1) 구글 스프레드시트를 하나 만들고 [확장 프로그램] > [Apps Script] 를 엽니다.
 *   2) 이 파일 전체를 Code.gs 에 붙여넣고 저장합니다.
 *   3) 함수 목록에서 `setupSheets` 를 선택해 실행 → 권한 승인 → 관리자 비밀번호 입력.
 *      (시트 5개 자동 생성 + 관리자 계정 admin + 직원 템플릿 wing01~wing09 생성)
 *   4) [배포] > [새 배포] > 유형: 웹 앱
 *        · 설명: WING 근태 API
 *        · 다음 사용자로 실행: 나
 *        · 액세스 권한: anyone (Anyone with the link)
 *      → 웹 앱 URL(https://script.google.com/macros/s/..../exec) 복사.
 *   5) attendance.html 의 [?api=웹앱URL] 링크 또는 화면의 [API 주소 설정]에 붙여넣어 연결.
 *   6) (선택) 개근 월차 자동 지급: 함수 `installMonthlyTrigger` 를 한 번 실행하면
 *      매월 1일 오전 9~10시에 지난달 개근분을 자동 지급하는 트리거가 등록됩니다.
 *
 * ▶ 수정 후에는 [배포] > [배포 관리] > 수정(연필) > 버전: 새 버전 > 배포 로
 *   다시 배포해야 웹 앱 URL에 반영됩니다.
 * ============================================================================
 */

var VERSION = '1.0.0';
var TZ = 'Asia/Seoul';
var TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 자동 로그인 30일

var SHEETS = {
  EMP: '직원목록',
  ATT: '출퇴근기록',
  LEAVE: '휴가신청',
  LEDGER: '월차부여이력',
  SET: '설정'
};

var HEADERS = {
  EMP: ['사번', '이름', '역할', '부서/직책', '입사일', '연락처', '상태', '비밀번호해시', '잔여월차', '비밀번호변경시각', '등록시각', '비고'],
  ATT: ['기록ID', '날짜', '사번', '이름', '출근시각', '출근판정', '출근사유', '퇴근시각', '퇴근판정', '퇴근사유', '근무시간(분)', '등록시각', '수정시각'],
  LEAVE: ['신청ID', '신청시각', '사번', '이름', '종류', '일수', '사용일', '사유', '상태', '처리자', '처리시각', '반려사유'],
  LEDGER: ['이력ID', '일자', '사번', '이름', '구분', '변동일수', '적용월/사용일', '사유/참조', '처리자', '등록시각'],
  SET: ['항목', '값', '설명']
};

var DEFAULT_SETTINGS = {
  companyName: '주식회사 윙',
  workStart: '10:00',        // 출근 정상 기준 (10:01~ 지각)
  workEnd: '18:00',          // 퇴근 정상 기준 (18:00 정시까지 정상, 이전은 조퇴)
  overtimeStart: '18:01',    // 이 시각부터 '야근사유' 필수
  halfDayAmStart: '14:00',   // 오전반차 승인일 출근 정상 기준
  halfDayPmEnd: '14:00',     // 오후반차 승인일 퇴근 정상 기준
  monthlyGrantDays: '1',     // 개근 시 지급 월차 일수
  holidays: ''               // 개근 계산에서 제외할 공휴일·휴무일 (YYYY-MM-DD,쉼표)
};
var SETTING_DESC = {
  companyName: '화면에 표시할 회사명',
  workStart: '출근 정상 기준 시각. 이 시각(분)까지 정상, 이후는 지각 사유 필수',
  workEnd: '퇴근 정상 기준 시각. 이 시각 전 퇴근은 조퇴 사유 필수',
  overtimeStart: '이 시각 이후 퇴근 시 야근 사유 필수 (workEnd보다 뒤여야 함)',
  halfDayAmStart: '오전반차 승인일의 출근 정상 기준 시각',
  halfDayPmEnd: '오후반차 승인일의 퇴근 정상 기준 시각',
  monthlyGrantDays: '전월 개근(결근 0일) 시 자동 부여할 월차 일수',
  holidays: '개근 정산에서 제외할 공휴일·휴무일 (YYYY-MM-DD, 쉼표로 구분)'
};

var LEAVE_TYPES = ['월차', '오전반차', '오후반차'];
var ROLE_ADMIN = '관리자';
var ROLE_EMP = '직원';

// ============================================================================
// 1. 웹 앱 진입점
// ============================================================================

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.action === 'ping') {
    return jsonOut_({ ok: true, data: { service: 'wing-attendance', version: VERSION, serverTime: Date.now() } });
  }
  return jsonOut_({
    ok: true,
    data: {
      service: 'wing-attendance',
      message: '주식회사 윙 근태·월차 API가 실행 중입니다. attendance.html 에서 연결하세요.',
      version: VERSION,
      serverTime: Date.now()
    }
  });
}

function doPost(e) {
  var req = null;
  try {
    var raw = (e && e.postData && e.postData.contents) || '';
    if (raw) {
      req = JSON.parse(raw);
    }
  } catch (err) {
    return jsonOut_(fail_('요청 형식이 올바르지 않습니다.', 'BAD_REQUEST'));
  }
  if (!req || typeof req !== 'object') {
    req = {};
    if (e && e.parameter) req = e.parameter; // form-urlencoded 요청도 허용
  }
  try {
    var out = handle_(req);
    if (out && out.ok && out.data && typeof out.data === 'object' && !Array.isArray(out.data) && !out.data.serverTime) {
      out.data.serverTime = Date.now();
    }
    return jsonOut_(out);
  } catch (err) {
    if (err && err.api) return jsonOut_(fail_(err.message, err.code));
    Logger.log('UNHANDLED ERROR: ' + (err && err.stack ? err.stack : err));
    return jsonOut_(fail_('서버 오류: ' + (err && err.message ? err.message : err), 'SERVER_ERROR'));
  }
}

function handle_(req) {
  var action = String(req.action || '').trim();
  if (!action) throw apiError_('action 값이 필요합니다.', 'BAD_REQUEST');

  if (action === 'ping') {
    return ok_({ service: 'wing-attendance', version: VERSION, serverTime: Date.now() });
  }
  if (action === 'login') {
    return ok_(doLogin_(req));
  }

  var auth = requireAuth_(req.token);
  var emp = auth.emp;

  switch (action) {
    case 'state': return ok_(buildState_(emp));
    case 'checkIn': return ok_(doCheckIn_(emp, req));
    case 'checkOut': return ok_(doCheckOut_(emp, req));
    case 'applyLeave': return ok_(doApplyLeave_(emp, req));
    case 'cancelLeave': return ok_(doCancelLeave_(emp, req));
    case 'changePassword': return ok_(doChangePassword_(emp, req));
    default: break;
  }

  if (action.indexOf('admin') === 0) {
    if (!isAdmin_(emp)) throw apiError_('관리자 권한이 필요합니다.', 'FORBIDDEN');
    switch (action) {
      case 'adminDashboard': return ok_(adminDashboard_(req));
      case 'adminMonthly': return ok_(adminMonthly_(req));
      case 'adminLeaves': return ok_(adminLeaves_(req));
      case 'adminLeaveDecision': return ok_(adminLeaveDecision_(emp, req));
      case 'adminAdjustLeave': return ok_(adminAdjustLeave_(emp, req));
      case 'adminGrantMonthly': return ok_(adminGrantMonthly_(emp, req));
      case 'adminEmployees': return ok_(adminEmployees_(req));
      case 'adminSaveEmployee': return ok_(adminSaveEmployee_(emp, req));
      case 'adminResetPassword': return ok_(adminResetPassword_(emp, req));
      case 'adminUpdateSettings': return ok_(adminUpdateSettings_(emp, req));
      default: break;
    }
  }

  throw apiError_('알 수 없는 요청입니다: ' + action, 'UNKNOWN_ACTION');
}

// ============================================================================
// 2. 시트 초기화 · 시트 읽기/쓰기 유틸
// ============================================================================

/**
 * 최초 1회 실행: 시트 5개 + 헤더 + 기본 설정 + 관리자 계정(admin) + 직원 템플릿(wing01~wing09) 생성.
 * 이미 데이터가 있으면 덮어쓰지 않습니다. (여러 번 실행해도 안전)
 */
function setupSheets() {
  var ui = null;
  try { ui = SpreadsheetApp.getUi(); } catch (err) { ui = null; }
  var props = PropertiesService.getScriptProperties();

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    var savedId = props.getProperty('WING_SS_ID');
    if (savedId) {
      try { ss = SpreadsheetApp.openById(savedId); } catch (err2) { ss = null; }
    }
    if (!ss) {
      ss = SpreadsheetApp.create('주식회사 윙 근태·월차 DB');
      props.setProperty('WING_SS_ID', ss.getId());
    }
  }

  // 1) 시트 5개 + 헤더
  var created = [];
  [SHEETS.EMP, SHEETS.ATT, SHEETS.LEAVE, SHEETS.LEDGER, SHEETS.SET].forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (!sh) {
      sh = ss.insertSheet(name);
      created.push(name);
    }
    var headers = HEADERS[keyOfSheet_(name)];
    var firstRow = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getValues()[0].map(function (v) { return String(v).trim(); }).filter(function (v) { return v !== ''; });
    if (firstRow.length === 0) {
      sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    }
    // 헤더 서식
    var headRange = sh.getRange(1, 1, 1, headers.length);
    headRange.setFontWeight('bold');
    headRange.setBackground('#00A833');
    headRange.setFontColor('#FFFFFF');
    headRange.setVerticalAlignment('middle');
    sh.setFrozenRows(1);
    // 날짜가 Date 객체로 자동 변환되지 않도록 전체를 텍스트 서식으로
    try {
      sh.getRange(1, 1, Math.max(sh.getMaxRows(), 1000), headers.length).setNumberFormat('@');
    } catch (e) { /* 서식 실패는 무시 */ }
    // 컬럼 폭
    try {
      for (var c = 1; c <= headers.length; c++) sh.setColumnWidth(c, Math.max(110, Math.min(260, headers[c - 1].length * 16 + 70)));
    } catch (e2) { /* 무시 */ }
  });

  // 기본 시트(Sheet1)가 비어 있으면 제거
  try {
    var def = ss.getSheetByName('Sheet1') || ss.getSheetByName('시트1');
    if (def && def.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(def);
  } catch (e3) { /* 무시 */ }

  // 2) 기본 설정값 기록
  var setSh = ss.getSheetByName(SHEETS.SET);
  var existingKeys = {};
  var setVals = setSh.getDataRange().getValues();
  for (var i = 1; i < setVals.length; i++) existingKeys[String(setVals[i][0]).trim()] = true;
  Object.keys(DEFAULT_SETTINGS).forEach(function (k) {
    if (!existingKeys[k]) setSh.appendRow([k, DEFAULT_SETTINGS[k], SETTING_DESC[k] || '']);
  });

  // 3) 비밀키(토큰 서명용) 확보
  ensureSecret_();

  // 4) 관리자 + 직원 템플릿 (비어 있을 때만)
  var empSh = ss.getSheetByName(SHEETS.EMP);
  var empRows = empSh.getLastRow() - 1;
  var note = '';
  if (empRows <= 0) {
    var adminPw = '';
    if (ui) {
      var resp = ui.prompt(
        '관리자 계정 생성 (1/1)',
        '관리자(대표) 계정의 비밀번호를 입력하세요. (4자 이상)\n아이디는 admin 으로 생성됩니다.',
        ui.ButtonSet.OK_CANCEL
      );
      if (resp.getSelectedButton() !== ui.Button.OK) {
        ui.alert('취소되었습니다. 시트는 생성되었지만 관리자 계정은 아직 없습니다. setupSheets()를 다시 실행하세요.');
        return;
      }
      adminPw = String(resp.getResponseText() || '').trim();
      if (adminPw.length < 4) {
        ui.alert('비밀번호는 4자 이상이어야 합니다. setupSheets()를 다시 실행하세요.');
        return;
      }
    } else {
      adminPw = String(props.getProperty('INITIAL_ADMIN_PW') || '');
      if (adminPw.length < 4) throw new Error('관리자 비밀번호가 필요합니다. 스프레드시트에서 setupSheets()를 실행하세요.');
    }

    var nowStamp = stampStr_(new Date());
    appendRow_(empSh, {
      '사번': 'admin', '이름': '관리자', '역할': ROLE_ADMIN, '부서/직책': '대표',
      '입사일': dateStr_(new Date()), '연락처': '', '상태': '재직',
      '비밀번호해시': makePwHash_(adminPw), '잔여월차': 0, '비밀번호변경시각': 0,
      '등록시각': nowStamp, '비고': '최초 설정 관리자 계정'
    });
    for (var w = 1; w <= 9; w++) {
      var lid = 'wing0' + w;
      appendRow_(empSh, {
        '사번': lid, '이름': '직원' + w, '역할': ROLE_EMP, '부서/직책': '',
        '입사일': dateStr_(new Date()), '연락처': '', '상태': '재직',
        '비밀번호해시': '', '잔여월차': 0, '비밀번호변경시각': 0,
        '등록시각': nowStamp, '비고': '템플릿 직원 — 이름·부서 수정 후 [비밀번호 초기화]로 비밀번호 설정'
      });
    }
    note = '\n- 관리자 계정 admin 생성 완료\n- 직원 템플릿 wing01~wing09 생성 완료 (비밀번호는 관리자 화면 [직원 관리 > 비밀번호 초기화]에서 설정)';
  } else {
    note = '\n- 기존 직원 데이터 ' + empRows + '건은 그대로 두었습니다.';
  }

  var msg = '✅ 주식회사 윙 근태 시스템 설정이 완료되었습니다.' +
    '\n- 새로 만든 시트: ' + (created.length ? created.join(', ') : '없음 (이미 존재)') + note +
    '\n\n다음 단계: [배포] > [새 배포] > 유형: 웹 앱 > 실행: 나 > 액세스: anyone → URL 복사 → attendance.html 의 [API 주소 설정]에 연결.' +
    '\n(선택) 매월 자동 개근 정산: 함수 installMonthlyTrigger 를 한 번 실행.';
  Logger.log(msg);
  if (ui) { try { ui.alert(msg); } catch (e4) { /* 무시 */ } }
  return msg;
}

/**
 * (선택) 매월 1일 오전 9~10시에 지난달 개근분을 자동 지급하는 시간 기반 트리거 등록.
 * 함수 목록에서 한 번 실행해 주세요.
 */
function installMonthlyTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function (t) {
    if (t.getHandlerFunction() === 'grantMonthlyLeave') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('grantMonthlyLeave')
    .timeBased()
    .onMonthDay(1)
    .atHour(9)
    .nearMinute(0)
    .create();
  var msg = '✅ 매월 1일 오전 9시경 지난달 개근 월차를 자동 지급하는 트리거를 등록했습니다.';
  Logger.log(msg);
  return msg;
}

/**
 * (시간 기반 트리거 전용 / 수동 실행 가능) 지난달 개근 직원에게 월차 자동 부여.
 * 트리거에 인자가 없으므로 지난달(전월 1일~말일)을 대상으로 합니다.
 */
function grantMonthlyLeave() {
  var month = prevMonth_('');
  var res = runMonthlyGrant_(month, '자동(트리거)');
  Logger.log('월차 자동 부여 ' + month + ': 지급 ' + res.granted.length + '명 / 제외 ' + res.skipped.length + '명');
  return res;
}

// ---- 시트 접근 ----

function getSS_() {
  var ss = null;
  try { ss = SpreadsheetApp.getActiveSpreadsheet(); } catch (e) { ss = null; }
  if (ss) return ss;
  var id = PropertiesService.getScriptProperties().getProperty('WING_SS_ID');
  if (id) {
    try { return SpreadsheetApp.openById(id); } catch (e2) { /* 무시 */ }
  }
  throw new Error('연결된 스프레드시트를 찾을 수 없습니다. 구글 시트의 [확장 프로그램 > Apps Script]에서 setupSheets()를 실행하세요.');
}

function keyOfSheet_(name) {
  if (name === SHEETS.EMP) return 'EMP';
  if (name === SHEETS.ATT) return 'ATT';
  if (name === SHEETS.LEAVE) return 'LEAVE';
  if (name === SHEETS.LEDGER) return 'LEDGER';
  return 'SET';
}

function getSheet_(name) {
  var sh = getSS_().getSheetByName(name);
  if (!sh) throw new Error('시트가 없습니다: ' + name + ' — setupSheets()를 먼저 실행해 주세요.');
  return sh;
}

function readTable_(name) {
  var sh = getSheet_(name);
  var values = sh.getDataRange().getValues();
  if (!values.length) return { sheet: sh, headers: [], rows: [] };
  var headers = values[0].map(function (h) { return String(h).trim(); });
  var rows = [];
  for (var i = 1; i < values.length; i++) {
    var r = values[i];
    var blank = true;
    for (var k = 0; k < r.length; k++) { if (String(r[k]).trim() !== '') { blank = false; break; } }
    if (blank) continue;
    var o = { _row: i + 1 };
    for (var j = 0; j < headers.length; j++) o[headers[j]] = r[j];
    rows.push(o);
  }
  return { sheet: sh, headers: headers, rows: rows };
}

function appendRow_(sh, obj) {
  var lastCol = Math.max(sh.getLastColumn(), 1);
  var headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
  var arr = headers.map(function (h) { return obj[h] === undefined || obj[h] === null ? '' : obj[h]; });
  sh.appendRow(arr);
}

function updateRow_(sh, rowIndex, obj) {
  var lastCol = Math.max(sh.getLastColumn(), 1);
  var headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
  var arr = headers.map(function (h) { return obj[h] === undefined || obj[h] === null ? '' : obj[h]; });
  sh.getRange(rowIndex, 1, 1, headers.length).setValues([arr]);
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// ============================================================================
// 3. 값 정규화 유틸
// ============================================================================

function str(v) { return v === undefined || v === null ? '' : String(v).trim(); }
function pad2(n) { n = Number(n); return (n < 10 ? '0' : '') + n; }
function round1(n) { return Math.round(Number(n) * 10) / 10; }
function toNum(v) {
  if (typeof v === 'number') return isNaN(v) ? 0 : v;
  var s = String(v === undefined || v === null ? '' : v).replace(/,/g, '').trim();
  if (s === '') return 0;
  var n = Number(s);
  return isNaN(n) ? 0 : n;
}

/** 'H:mm' / Date → 'HH:mm'. 형식이 아니면 '' */
function normHM_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'HH:mm');
  var s = String(v === undefined || v === null ? '' : v).trim();
  var m = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!m) return '';
  var h = Number(m[1]), mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return '';
  return pad2(h) + ':' + pad2(mi);
}
function hmToMin_(hm) {
  var n = normHM_(hm);
  if (!n) return 0;
  var p = n.split(':');
  return Number(p[0]) * 60 + Number(p[1]);
}

function cellDate_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  var s = String(v === undefined || v === null ? '' : v).trim();
  var m = s.match(/^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/);
  if (m) return m[1] + '-' + pad2(m[2]) + '-' + pad2(m[3]);
  return s;
}
function cellTime_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'HH:mm');
  var s = String(v === undefined || v === null ? '' : v).trim();
  var m = s.match(/(\d{1,2}):(\d{2})/);
  if (!m) return '';
  return pad2(m[1]) + ':' + m[2];
}
function cellStamp_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd HH:mm:ss');
  return String(v === undefined || v === null ? '' : v).trim();
}
function isValidDate_(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  var y = Number(s.slice(0, 4)), m = Number(s.slice(5, 7)), d = Number(s.slice(8, 10));
  var dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
function isValidMonth_(s) {
  if (!/^\d{4}-\d{2}$/.test(s)) return false;
  var m = Number(s.slice(5, 7));
  return m >= 1 && m <= 12;
}

// ---- 시간(Asia/Seoul) ----
function dateStr_(d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd'); }
function timeStr_(d) { return Utilities.formatDate(d, TZ, 'HH:mm'); }
function stampStr_(d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd HH:mm:ss'); }
function monthStr_(d) { return Utilities.formatDate(d, TZ, 'yyyy-MM'); }
function addMonths_(month, delta) {
  var y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7)) - 1 + delta;
  y += Math.floor(m / 12);
  m = ((m % 12) + 12) % 12;
  return y + '-' + pad2(m + 1);
}
function prevMonth_(month) {
  var base = month && isValidMonth_(month) ? month : monthStr_(new Date());
  return addMonths_(base, -1);
}
/** 'YYYY-MM' 의 모든 날짜 [{date, dow}] (dow: 0=일 … 6=토) */
function monthDates_(month) {
  var y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7));
  var out = [];
  for (var d = 1; d <= 31; d++) {
    var dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCMonth() !== m - 1) break;
    out.push({ date: y + '-' + pad2(m) + '-' + pad2(d), dow: dt.getUTCDay() });
  }
  return out;
}

// ============================================================================
// 4. 설정 · 비밀번호 · 토큰
// ============================================================================

function ensureSecret_() {
  var props = PropertiesService.getScriptProperties();
  var s = props.getProperty('WING_TOKEN_SECRET');
  if (!s) {
    s = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty('WING_TOKEN_SECRET', s);
  }
  return s;
}
function getSecret_() {
  return ensureSecret_();
}

function makePwHash_(pw) {
  var salt = Utilities.getUuid().replace(/-/g, '');
  return salt + '$' + hashPw_(pw, salt);
}
function hashPw_(pw, salt) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + String(pw), Utilities.Charset.UTF_8);
  return Utilities.base64EncodeWebSafe(bytes);
}
function verifyPassword_(pw, stored) {
  stored = str(stored);
  if (!stored || stored.indexOf('$') < 0) return false;
  var parts = stored.split('$');
  var salt = parts[0], hash = parts[1];
  if (!salt || !hash) return false;
  return hashPw_(pw, salt) === hash;
}

function hashTag_(pwHash) {
  var s = str(pwHash);
  if (!s) return '';
  var h = 5381;
  for (var i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36) + s.length.toString(36);
}

function makeToken_(emp) {
  var payload = { u: emp.loginId, iat: Date.now(), exp: Date.now() + TOKEN_TTL_MS, ph: hashTag_(emp._pwHash) };
  var p = Utilities.base64EncodeWebSafe(JSON.stringify(payload));
  return p + '.' + sign_(p);
}
function sign_(data) {
  var sig = Utilities.computeHmacSha256Signature(data, getSecret_());
  return Utilities.base64EncodeWebSafe(sig);
}
function verifyToken_(token) {
  token = str(token);
  if (!token || token.indexOf('.') < 0) return null;
  var parts = token.split('.');
  if (parts.length !== 2) return null;
  if (sign_(parts[0]) !== parts[1]) return null;
  try {
    var json = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString('UTF-8');
    var payload = JSON.parse(json);
    if (!payload || !payload.u || !payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

function getSettings_() {
  var t = readTable_(SHEETS.SET);
  var out = {};
  Object.keys(DEFAULT_SETTINGS).forEach(function (k) { out[k] = DEFAULT_SETTINGS[k]; });
  t.rows.forEach(function (r) {
    var k = str(r['항목']);
    if (k && Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, k)) {
      var v = str(r['값']);
      if (v !== '') out[k] = v;
    }
  });
  ['workStart', 'workEnd', 'overtimeStart', 'halfDayAmStart', 'halfDayPmEnd'].forEach(function (k) {
    var v = normHM_(out[k]);
    out[k] = v || DEFAULT_SETTINGS[k];
  });
  var gd = Number(out.monthlyGrantDays);
  out.monthlyGrantDays = String(gd > 0 ? gd : 1);
  return out;
}

function saveSettings_(out) {
  var sh = getSheet_(SHEETS.SET);
  var values = sh.getDataRange().getValues();
  var headers = values[0].map(function (h) { return String(h).trim(); });
  var idxKey = headers.indexOf('항목'), idxVal = headers.indexOf('값'), idxDesc = headers.indexOf('설명');
  var rowByKey = {};
  for (var i = 1; i < values.length; i++) rowByKey[str(values[i][idxKey])] = i + 1;
  Object.keys(DEFAULT_SETTINGS).forEach(function (k) {
    var v = out[k] === undefined ? DEFAULT_SETTINGS[k] : out[k];
    if (rowByKey[k]) {
      sh.getRange(rowByKey[k], idxVal + 1).setValue(v);
    } else {
      appendRow_(sh, { '항목': k, '값': v, '설명': SETTING_DESC[k] || '' });
    }
  });
}

// ============================================================================
// 5. 도메인 변환 · 판정 로직
// ============================================================================

function normRole_(v) {
  var s = str(v).toLowerCase();
  if (s === 'admin' || s === '관리자' || s === '관리자(대표)' || s === ROLE_ADMIN) return 'admin';
  return 'employee';
}
function roleLabel_(role) { return role === 'admin' ? ROLE_ADMIN : ROLE_EMP; }
function isAdmin_(emp) { return !!emp && emp.role === 'admin'; }

function isActiveRow_(row) {
  var s = str(row['상태']);
  if (!s) return true;
  return ['재직', '활성', 'active', '재직중'].indexOf(s) >= 0;
}

function rowToEmp_(row) {
  var bal = round1(toNum(row['잔여월차']));
  return {
    loginId: str(row['사번']),
    name: str(row['이름']),
    role: normRole_(row['역할']),
    dept: str(row['부서/직책']),
    hireDate: cellDate_(row['입사일']),
    phone: str(row['연락처']),
    status: str(row['상태']) || '재직',
    leaveBalance: bal,
    pwChangedAt: toNum(row['비밀번호변경시각']),
    createdAt: cellStamp_(row['등록시각']),
    note: str(row['비고']),
    _row: row._row || 0,
    _pwHash: str(row['비밀번호해시'])
  };
}
function publicEmp_(emp) {
  return {
    loginId: emp.loginId, name: emp.name, role: emp.role, dept: emp.dept,
    hireDate: emp.hireDate, phone: emp.phone, status: emp.status,
    leaveBalance: emp.leaveBalance, createdAt: emp.createdAt, note: emp.note
  };
}

function rowToRecord_(row) {
  return {
    id: str(row['기록ID']),
    date: cellDate_(row['날짜']),
    loginId: str(row['사번']),
    name: str(row['이름']),
    checkIn: cellTime_(row['출근시각']),
    checkInStatus: str(row['출근판정']),
    checkInReason: str(row['출근사유']),
    checkOut: cellTime_(row['퇴근시각']),
    checkOutStatus: str(row['퇴근판정']),
    checkOutReason: str(row['퇴근사유']),
    workMinutes: toNum(row['근무시간(분)']),
    createdAt: cellStamp_(row['등록시각']),
    updatedAt: cellStamp_(row['수정시각']),
    _row: row._row || 0
  };
}

function rowToLeave_(row) {
  var days = toNum(row['일수']);
  if (!days) days = str(row['종류']) === '월차' ? 1 : 0.5;
  return {
    id: str(row['신청ID']),
    createdAt: cellStamp_(row['신청시각']),
    loginId: str(row['사번']),
    name: str(row['이름']),
    type: str(row['종류']),
    days: round1(days),
    date: cellDate_(row['사용일']),
    reason: str(row['사유']),
    status: str(row['상태']) || '대기',
    by: str(row['처리자']),
    decidedAt: cellStamp_(row['처리시각']),
    rejectReason: str(row['반려사유']),
    _row: row._row || 0
  };
}

function rowToLedger_(row) {
  return {
    id: str(row['이력ID']),
    date: cellDate_(row['일자']),
    loginId: str(row['사번']),
    name: str(row['이름']),
    kind: str(row['구분']),
    delta: round1(toNum(row['변동일수'])),
    applyMonth: str(row['적용월/사용일']),
    memo: str(row['사유/참조']),
    by: str(row['처리자']),
    createdAt: cellStamp_(row['등록시각'])
  };
}

/**
 * 출근 판정: HH:mm ≤ 기준 시각이면 '정상', 이후면 '지각'
 *  - 오전반차 승인일에는 기준 시각을 halfDayAmStart 로 완화.
 */
function classifyCheckIn_(hm, leaveType, settings) {
  var threshold = leaveType === '오전반차' ? settings.halfDayAmStart : settings.workStart;
  return normHM_(hm) <= normHM_(threshold) ? '정상' : '지각';
}

/**
 * 퇴근 판정
 *  - 오후반차 승인일: halfDayPmEnd 이후 ~ overtimeStart 전 → '정상'(반차), 그 전 → '조퇴', overtimeStart 이후 → '야근'
 *  - 그 외: workEnd 전 → '조퇴', workEnd ~ overtimeStart 전(기본 18:00 정시) → '정상', overtimeStart 이후 → '야근'
 */
function classifyCheckOut_(hm, leaveType, settings) {
  var t = normHM_(hm);
  var ot = normHM_(settings.overtimeStart);
  if (leaveType === '오후반차') {
    var pm = normHM_(settings.halfDayPmEnd);
    if (t < pm) return '조퇴';
    if (t >= ot) return '야근';
    return '정상';
  }
  var end = normHM_(settings.workEnd);
  if (t < end) return '조퇴';
  if (t >= ot) return '야근';
  return '정상';
}

function overtimeReasonText_(settings) {
  var h = Number(String(settings.workEnd || '18:00').split(':')[0]);
  return h + '시 이후 야근사유를 적어주세요';
}

// ============================================================================
// 6. 인증 · 직원 API
// ============================================================================

function requireAuth_(token) {
  var payload = verifyToken_(token);
  if (!payload) throw apiError_('로그인이 필요합니다. 다시 로그인해 주세요.', 'UNAUTHORIZED');
  var t = readTable_(SHEETS.EMP);
  var row = null;
  for (var i = 0; i < t.rows.length; i++) {
    if (str(t.rows[i]['사번']).toLowerCase() === String(payload.u).toLowerCase()) { row = t.rows[i]; break; }
  }
  if (!row) throw apiError_('계정을 찾을 수 없습니다.', 'UNAUTHORIZED');
  if (!isActiveRow_(row)) throw apiError_('비활성화된 계정입니다. 관리자에게 문의해 주세요.', 'INACTIVE');
  // 비밀번호(해시)가 바뀌면 이전에 발급된 토큰은 즉시 무효화
  if (payload.ph !== hashTag_(str(row['비밀번호해시']))) {
    throw apiError_('비밀번호가 변경되어 다시 로그인해야 합니다.', 'UNAUTHORIZED');
  }
  var changed = toNum(row['비밀번호변경시각']);
  if (changed > 0 && Number(payload.iat) < changed - 2000) {
    throw apiError_('비밀번호가 변경되어 다시 로그인해야 합니다.', 'UNAUTHORIZED');
  }
  return { emp: rowToEmp_(row), payload: payload };
}

function doLogin_(req) {
  var loginId = str(req.loginId).toLowerCase();
  var pw = String(req.password === undefined || req.password === null ? '' : req.password);
  if (!loginId || !pw) throw apiError_('아이디와 비밀번호를 입력해 주세요.', 'BAD_REQUEST');

  var cache = CacheService.getScriptCache();
  var lockKey = 'wing_login_lock_' + loginId;
  if (cache.get(lockKey)) {
    throw apiError_('로그인 시도가 너무 많습니다. 10분 후에 다시 시도해 주세요.', 'LOCKED');
  }

  var t = readTable_(SHEETS.EMP);
  var row = null;
  for (var i = 0; i < t.rows.length; i++) {
    if (str(t.rows[i]['사번']).toLowerCase() === loginId) { row = t.rows[i]; break; }
  }
  var failKey = 'wing_login_fail_' + loginId;
  if (!row || !verifyPassword_(pw, str(row['비밀번호해시']))) {
    var cnt = Number(cache.get(failKey) || 0) + 1;
    cache.put(failKey, String(cnt), 600);
    if (cnt >= 8) cache.put(lockKey, '1', 600);
    throw apiError_('아이디 또는 비밀번호가 올바르지 않습니다.', 'INVALID_CREDENTIALS');
  }
  if (!isActiveRow_(row)) {
    throw apiError_('비활성화된 계정입니다. 관리자에게 문의해 주세요.', 'INACTIVE');
  }
  cache.remove(failKey);
  var emp = rowToEmp_(row);
  return {
    token: makeToken_(emp),
    user: publicEmp_(emp),
    settings: getSettings_(),
    serverTime: Date.now()
  };
}

function getMyLeaveToday_(leaves, date, loginId) {
  for (var i = 0; i < leaves.length; i++) {
    var l = leaves[i];
    if (l.loginId === loginId && l.date === date && l.status === '승인') return l;
  }
  return null;
}

function buildState_(emp) {
  var now = new Date();
  var today = dateStr_(now);
  var month = today.slice(0, 7);
  var settings = getSettings_();

  var attRows = readTable_(SHEETS.ATT).rows.map(rowToRecord_);
  var myRecs = attRows.filter(function (r) { return r.loginId === emp.loginId; });
  var todayRecord = null;
  myRecs.forEach(function (r) { if (r.date === today) todayRecord = r; });
  var monthRecords = myRecs.filter(function (r) { return r.date.slice(0, 7) === month; })
    .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });

  var allLeaves = readTable_(SHEETS.LEAVE).rows.map(rowToLeave_);
  var myLeaves = allLeaves.filter(function (l) { return l.loginId === emp.loginId; })
    .sort(function (a, b) { return (b.createdAt || '').localeCompare(a.createdAt || ''); });
  var todayLeave = getMyLeaveToday_(myLeaves, today, emp.loginId);

  var ledger = readTable_(SHEETS.LEDGER).rows.map(rowToLedger_)
    .filter(function (x) { return x.loginId === emp.loginId; })
    .sort(function (a, b) { return (b.createdAt || '').localeCompare(a.createdAt || ''); })
    .slice(0, 20);

  return {
    me: publicEmp_(emp),
    settings: settings,
    serverTime: Date.now(),
    today: { date: today, record: todayRecord, leave: todayLeave },
    monthRecords: monthRecords,
    leaves: myLeaves,
    ledger: ledger
  };
}

function doCheckIn_(emp, req) {
  return withLock_(function () {
    var now = new Date();
    var date = dateStr_(now);
    var hm = timeStr_(now);
    var settings = getSettings_();
    var tAtt = readTable_(SHEETS.ATT);
    var exists = null;
    tAtt.rows.forEach(function (row) {
      if (cellDate_(row['날짜']) === date && str(row['사번']) === emp.loginId) exists = row;
    });
    if (exists) throw apiError_('이미 오늘 출근 처리되었습니다. (' + cellTime_(exists['출근시각']) + ')', 'ALREADY_CHECKED_IN');

    var leaves = readTable_(SHEETS.LEAVE).rows.map(rowToLeave_);
    var leave = getMyLeaveToday_(leaves, date, emp.loginId);
    if (leave && leave.type === '월차') {
      throw apiError_('오늘은 월차 승인일입니다. 출근 처리 없이 휴가로 기록됩니다.', 'ON_LEAVE');
    }
    var leaveType = leave ? leave.type : '';
    var status = classifyCheckIn_(hm, leaveType, settings);
    var reason = str(req.reason);
    if (status === '지각' && !reason) {
      throw apiError_('지각 사유를 입력해 주세요. (출근 기준 ' + settings.workStart + ')', 'NEED_REASON');
    }
    if (status === '정상') reason = '';

    var stamp = stampStr_(now);
    var rec = {
      '기록ID': date + '_' + emp.loginId,
      '날짜': date,
      '사번': emp.loginId,
      '이름': emp.name,
      '출근시각': hm,
      '출근판정': status,
      '출근사유': reason,
      '퇴근시각': '',
      '퇴근판정': '',
      '퇴근사유': '',
      '근무시간(분)': '',
      '등록시각': stamp,
      '수정시각': stamp
    };
    appendRow_(tAtt.sheet, rec);
    return {
      notice: { kind: status === '지각' ? 'warn' : 'ok', text: '출근 처리 완료 · ' + hm + ' ' + status + (status === '지각' ? ' (사유 기록됨)' : '') },
      result: status,
      state: buildStateFresh_(emp)
    };
  });
}

function doCheckOut_(emp, req) {
  return withLock_(function () {
    var now = new Date();
    var date = dateStr_(now);
    var hm = timeStr_(now);
    var settings = getSettings_();
    var tAtt = readTable_(SHEETS.ATT);
    var idx = -1, row = null;
    for (var i = 0; i < tAtt.rows.length; i++) {
      if (cellDate_(tAtt.rows[i]['날짜']) === date && str(tAtt.rows[i]['사번']) === emp.loginId) {
        idx = i; row = tAtt.rows[i]; break;
      }
    }
    if (!row) throw apiError_('오늘 출근 기록이 없습니다. 먼저 출근 처리를 해 주세요.', 'NO_CHECK_IN');
    if (cellTime_(row['퇴근시각'])) {
      throw apiError_('이미 오늘 퇴근 처리되었습니다. (' + cellTime_(row['퇴근시각']) + ')', 'ALREADY_CHECKED_OUT');
    }

    var leaves = readTable_(SHEETS.LEAVE).rows.map(rowToLeave_);
    var leave = getMyLeaveToday_(leaves, date, emp.loginId);
    if (leave && leave.type === '월차') throw apiError_('오늘은 월차 승인일입니다.', 'ON_LEAVE');
    var leaveType = leave ? leave.type : '';

    var status = classifyCheckOut_(hm, leaveType, settings);
    var reason = str(req.reason);
    if (status === '조퇴' && !reason) {
      throw apiError_('근무시간 전 퇴근(조퇴) 사유를 입력해 주세요. (퇴근 기준 ' + settings.workEnd + ')', 'NEED_REASON');
    }
    if (status === '야근' && !reason) {
      throw apiError_(overtimeReasonText_(settings) + ' (필수)', 'NEED_REASON');
    }
    if (status === '정상') reason = '';

    var checkIn = cellTime_(row['출근시각']);
    var minutes = Math.max(0, hmToMin_(hm) - hmToMin_(checkIn));
    row['퇴근시각'] = hm;
    row['퇴근판정'] = status;
    row['퇴근사유'] = reason;
    row['근무시간(분)'] = minutes;
    row['수정시각'] = stampStr_(now);
    updateRow_(tAtt.sheet, row['_row'], row);
    return {
      notice: { kind: (status === '조퇴' || status === '야근') ? 'warn' : 'ok', text: '퇴근 처리 완료 · ' + hm + ' ' + status + (status !== '정상' ? ' (사유 기록됨)' : '') },
      result: status,
      state: buildStateFresh_(emp)
    };
  });
}

/** 트랜잭션(락) 안에서 최신 상태를 다시 읽어 반환 */
function buildStateFresh_(emp) {
  var t = readTable_(SHEETS.EMP);
  var row = null;
  for (var i = 0; i < t.rows.length; i++) {
    if (str(t.rows[i]['사번']) === emp.loginId) { row = t.rows[i]; break; }
  }
  return buildState_(row ? rowToEmp_(row) : emp);
}

function doApplyLeave_(emp, req) {
  return withLock_(function () {
    var type = str(req.type);
    if (LEAVE_TYPES.indexOf(type) < 0) throw apiError_('휴가 종류가 올바르지 않습니다.', 'BAD_REQUEST');
    var date = cellDate_(req.date);
    if (!isValidDate_(date)) throw apiError_('날짜를 올바르게 입력해 주세요.', 'BAD_REQUEST');
    var reason = str(req.reason);
    if (!reason) throw apiError_('휴가 사유를 입력해 주세요.', 'BAD_REQUEST');
    if (reason.length > 200) throw apiError_('사유는 200자 이내로 입력해 주세요.', 'BAD_REQUEST');
    var days = type === '월차' ? 1 : 0.5;
    var now = new Date();
    var today = dateStr_(now);
    if (date < today) throw apiError_('지난 날짜는 신청할 수 없습니다.', 'BAD_REQUEST');

    var leaves = readTable_(SHEETS.LEAVE).rows.map(rowToLeave_);
    for (var i = 0; i < leaves.length; i++) {
      var l = leaves[i];
      if (l.loginId === emp.loginId && l.date === date && (l.status === '대기' || l.status === '승인')) {
        throw apiError_('해당 날짜에 이미 신청 또는 승인된 휴가가 있습니다. (' + l.type + ', ' + l.status + ')', 'DUPLICATE');
      }
    }
    // 당일 이미 퇴근까지 마친 날은 신청 불가
    var att = readTable_(SHEETS.ATT).rows.map(rowToRecord_);
    for (var j = 0; j < att.length; j++) {
      if (att[j].loginId === emp.loginId && att[j].date === date && att[j].checkOut) {
        throw apiError_('이미 퇴근 완료된 날짜에는 휴가를 신청할 수 없습니다.', 'BAD_REQUEST');
      }
    }
    // 잔여 확인 (승인 시 재확인)
    var fresh = currentEmp_(emp.loginId);
    if (fresh.leaveBalance < days) {
      throw apiError_('잔여 월차가 부족합니다. (잔여 ' + fresh.leaveBalance + '일 / 필요 ' + days + '일)', 'INSUFFICIENT_BALANCE');
    }

    var stamp = stampStr_(now);
    var id = 'L' + Utilities.formatDate(now, TZ, 'yyyyMMddHHmmss') + Math.floor(Math.random() * 900 + 100);
    appendRow_(getSheet_(SHEETS.LEAVE), {
      '신청ID': id, '신청시각': stamp, '사번': fresh.loginId, '이름': fresh.name,
      '종류': type, '일수': days, '사용일': date, '사유': reason,
      '상태': '대기', '처리자': '', '처리시각': '', '반려사유': ''
    });
    return {
      notice: { kind: 'ok', text: type + ' 신청을 접수했습니다. 관리자 승인 후 잔여 월차에서 ' + days + '일 차감됩니다.' },
      state: buildStateFresh_(emp)
    };
  });
}

function doCancelLeave_(emp, req) {
  return withLock_(function () {
    var id = str(req.id);
    var t = readTable_(SHEETS.LEAVE);
    var row = null;
    for (var i = 0; i < t.rows.length; i++) {
      if (str(t.rows[i]['신청ID']) === id) { row = t.rows[i]; break; }
    }
    if (!row) throw apiError_('신청 내역을 찾을 수 없습니다.', 'NOT_FOUND');
    if (str(row['사번']) !== emp.loginId) throw apiError_('본인 신청만 취소할 수 있습니다.', 'FORBIDDEN');
    if (str(row['상태']) !== '대기') throw apiError_('대기 상태인 신청만 취소할 수 있습니다.', 'BAD_REQUEST');
    row['상태'] = '취소';
    row['처리자'] = emp.name + '(신청자)';
    row['처리시각'] = stampStr_(new Date());
    updateRow_(t.sheet, row['_row'], row);
    return { notice: { kind: 'ok', text: '신청을 취소했습니다.' }, state: buildStateFresh_(emp) };
  });
}

function doChangePassword_(emp, req) {
  return withLock_(function () {
    var cur = String(req.currentPassword === undefined || req.currentPassword === null ? '' : req.currentPassword);
    var next = String(req.newPassword === undefined || req.newPassword === null ? '' : req.newPassword);
    if (!cur || !next) throw apiError_('현재 비밀번호와 새 비밀번호를 입력해 주세요.', 'BAD_REQUEST');
    if (next.length < 4 || next.length > 40) throw apiError_('새 비밀번호는 4자 이상 40자 이하로 입력해 주세요.', 'BAD_REQUEST');
    var t = readTable_(SHEETS.EMP);
    var row = null;
    for (var i = 0; i < t.rows.length; i++) {
      if (str(t.rows[i]['사번']) === emp.loginId) { row = t.rows[i]; break; }
    }
    if (!row) throw apiError_('계정을 찾을 수 없습니다.', 'NOT_FOUND');
    if (!verifyPassword_(cur, str(row['비밀번호해시']))) throw apiError_('현재 비밀번호가 올바르지 않습니다.', 'INVALID_PASSWORD');
    if (cur === next) throw apiError_('새 비밀번호가 현재 비밀번호와 같습니다.', 'BAD_REQUEST');
    row['비밀번호해시'] = makePwHash_(next);
    row['비밀번호변경시각'] = Date.now();
    updateRow_(t.sheet, row['_row'], row);
    var fresh = rowToEmp_(row);
    return {
      notice: { kind: 'ok', text: '비밀번호를 변경했습니다.' },
      token: makeToken_(fresh),
      state: buildStateFresh_(fresh)
    };
  });
}

function currentEmp_(loginId) {
  var t = readTable_(SHEETS.EMP);
  for (var i = 0; i < t.rows.length; i++) {
    if (str(t.rows[i]['사번']).toLowerCase() === String(loginId).toLowerCase()) return rowToEmp_(t.rows[i]);
  }
  return null;
}

function findEmpRow_(t, loginId) {
  for (var i = 0; i < t.rows.length; i++) {
    if (str(t.rows[i]['사번']).toLowerCase() === String(loginId).toLowerCase()) return t.rows[i];
  }
  return null;
}

function findEmpRowIndex_(t, loginId) {
  for (var i = 0; i < t.rows.length; i++) {
    if (str(t.rows[i]['사번']).toLowerCase() === String(loginId).toLowerCase()) return i;
  }
  return -1;
}

// ============================================================================
// 7. 관리자 API
// ============================================================================

function adminDashboard_(req) {
  var settings = getSettings_();
  var now = new Date();
  var date = cellDate_(req.date) || dateStr_(now);
  if (!isValidDate_(date)) date = dateStr_(now);

  var emps = readTable_(SHEETS.EMP).rows.map(rowToEmp_).filter(function (e) { return e.status !== '비활성' && e.status !== '퇴사'; });
  var att = readTable_(SHEETS.ATT).rows.map(rowToRecord_).filter(function (r) { return r.date === date; });
  var leaves = readTable_(SHEETS.LEAVE).rows.map(rowToLeave_).filter(function (l) { return l.date === date && l.status === '승인'; });

  var list = emps.map(function (emp) {
    var rec = null, leave = null;
    att.forEach(function (r) { if (r.loginId === emp.loginId) rec = r; });
    leaves.forEach(function (l) { if (l.loginId === emp.loginId) leave = l; });
    var leaveType = leave ? leave.type : '';
    var state = '미출근';
    if (leaveType === '월차') state = '월차';
    else if (rec && rec.checkIn) state = rec.checkOut ? '퇴근완료' : '근무중';
    else if (leaveType) state = leaveType; // 오전반차 · 오후반차 (아직 출근 전)
    var tags = [];
    if (rec) {
      if (rec.checkInStatus === '지각') tags.push('지각');
      if (rec.checkOutStatus === '조퇴') tags.push('조퇴');
      if (rec.checkOutStatus === '야근') tags.push('야근');
    }
    return {
      loginId: emp.loginId, name: emp.name, dept: emp.dept, role: emp.role, status: emp.status,
      leaveBalance: emp.leaveBalance, date: date, state: state,
      leaveType: leaveType, leaveReason: leave ? leave.reason : '', leaveDays: leave ? leave.days : 0,
      checkIn: rec ? rec.checkIn : '', checkInStatus: rec ? rec.checkInStatus : '', checkInReason: rec ? rec.checkInReason : '',
      checkOut: rec ? rec.checkOut : '', checkOutStatus: rec ? rec.checkOutStatus : '', checkOutReason: rec ? rec.checkOutReason : '',
      workMinutes: rec ? rec.workMinutes : 0,
      tags: tags
    };
  });

  var summary = { total: list.length, checkedIn: 0, working: 0, done: 0, late: 0, early: 0, overtime: 0, onLeave: 0, absent: 0 };
  list.forEach(function (x) {
    if (x.checkIn) summary.checkedIn++;
    if (x.state === '근무중') summary.working++;
    if (x.state === '퇴근완료') summary.done++;
    if (x.tags.indexOf('지각') >= 0) summary.late++;
    if (x.tags.indexOf('조퇴') >= 0) summary.early++;
    if (x.tags.indexOf('야근') >= 0) summary.overtime++;
    if (x.leaveType) summary.onLeave++;
    if (x.state === '미출근') summary.absent++;
  });

  return { date: date, settings: settings, employees: list, summary: summary };
}

function adminMonthly_(req) {
  var now = new Date();
  var month = str(req.month) && isValidMonth_(str(req.month)) ? str(req.month) : monthStr_(now);
  var filterId = str(req.loginId);
  var settings = getSettings_();

  var emps = readTable_(SHEETS.EMP).rows.map(rowToEmp_);
  var att = readTable_(SHEETS.ATT).rows.map(rowToRecord_).filter(function (r) { return r.date.slice(0, 7) === month; });
  var leaves = readTable_(SHEETS.LEAVE).rows.map(rowToLeave_).filter(function (l) { return l.date.slice(0, 7) === month && l.status === '승인'; });

  // 직원 필터 목록 (해당 월 데이터가 있거나 재직 중인 직원)
  var dataIds = {};
  att.forEach(function (r) { dataIds[r.loginId] = true; });
  leaves.forEach(function (l) { dataIds[l.loginId] = true; });
  var empOptions = emps.filter(function (e) { return dataIds[e.loginId] || (e.status !== '비활성' && e.status !== '퇴사'); })
    .map(function (e) { return { loginId: e.loginId, name: e.name, dept: e.dept }; });

  // (날짜|사번) 병합 행
  var map = {};
  function keyOf(date, lid) { return date + '|' + lid; }
  function ensureRow(date, lid) {
    var k = keyOf(date, lid);
    if (!map[k]) {
      var e = null;
      emps.forEach(function (x) { if (x.loginId === lid) e = x; });
      map[k] = {
        date: date, loginId: lid, name: e ? e.name : '', dept: e ? e.dept : '',
        checkIn: '', checkInStatus: '', checkInReason: '',
        checkOut: '', checkOutStatus: '', checkOutReason: '',
        workMinutes: 0, leaveType: '', leaveDays: 0, leaveReason: ''
      };
    }
    return map[k];
  }
  att.forEach(function (r) {
    var row = ensureRow(r.date, r.loginId);
    row.name = r.name || row.name;
    row.checkIn = r.checkIn; row.checkInStatus = r.checkInStatus; row.checkInReason = r.checkInReason;
    row.checkOut = r.checkOut; row.checkOutStatus = r.checkOutStatus; row.checkOutReason = r.checkOutReason;
    row.workMinutes = r.workMinutes;
  });
  leaves.forEach(function (l) {
    var row = ensureRow(l.date, l.loginId);
    row.name = l.name || row.name;
    // 같은 날 휴가가 2건이면 합산
    row.leaveDays = round1(row.leaveDays + l.days);
    row.leaveType = row.leaveType ? row.leaveType + '·' + l.type : l.type;
    row.leaveReason = row.leaveReason ? row.leaveReason + ' / ' + l.reason : l.reason;
  });

  var rows = Object.keys(map).map(function (k) { return map[k]; });
  if (filterId) rows = rows.filter(function (r) { return r.loginId === filterId; });
  rows.sort(function (a, b) { return a.date !== b.date ? (a.date < b.date ? -1 : 1) : (a.loginId < b.loginId ? -1 : a.loginId > b.loginId ? 1 : 0); });

  // 직원별 집계
  var summary = [];
  empOptions.forEach(function (e) {
    if (filterId && e.loginId !== filterId) return;
    var emp = null;
    emps.forEach(function (x) { if (x.loginId === e.loginId) emp = x; });
    var s = { loginId: e.loginId, name: e.name, dept: e.dept, status: emp ? emp.status : '', leaveBalance: emp ? emp.leaveBalance : 0,
      attendDays: 0, late: 0, early: 0, overtime: 0, fullLeaveDays: 0, halfLeaveDays: 0 };
    var dates = {};
    rows.forEach(function (r) {
      if (r.loginId !== e.loginId) return;
      if (r.checkIn && !dates[r.date]) { dates[r.date] = true; s.attendDays++; }
      if (r.checkInStatus === '지각') s.late++;
      if (r.checkOutStatus === '조퇴') s.early++;
      if (r.checkOutStatus === '야근') s.overtime++;
    });
    leaves.forEach(function (l) {
      if (l.loginId !== e.loginId) return;
      if (l.type === '월차') s.fullLeaveDays = round1(s.fullLeaveDays + l.days);
      else s.halfLeaveDays = round1(s.halfLeaveDays + l.days);
    });
    if (s.attendDays || s.fullLeaveDays || s.halfLeaveDays || (emp && emp.status !== '비활성' && emp.status !== '퇴사')) summary.push(s);
  });

  return { month: month, filterId: filterId, employees: empOptions, rows: rows, summary: summary, settings: settings };
}

function adminLeaves_(req) {
  var all = readTable_(SHEETS.LEAVE).rows.map(rowToLeave_);
  var pending = all.filter(function (l) { return l.status === '대기'; })
    .sort(function (a, b) { return (a.createdAt || '').localeCompare(b.createdAt || ''); });
  var history = all.filter(function (l) { return l.status !== '대기'; })
    .sort(function (a, b) { return (b.decidedAt || b.createdAt || '').localeCompare(a.decidedAt || a.createdAt || ''); })
    .slice(0, 100);
  var emps = readTable_(SHEETS.EMP).rows.map(rowToEmp_);
  var balances = emps.filter(function (e) { return e.status !== '비활성' && e.status !== '퇴사'; })
    .map(function (e) { return { loginId: e.loginId, name: e.name, dept: e.dept, role: e.role, leaveBalance: e.leaveBalance, status: e.status }; });
  var ledger = readTable_(SHEETS.LEDGER).rows.map(rowToLedger_)
    .sort(function (a, b) { return (b.createdAt || '').localeCompare(a.createdAt || ''); })
    .slice(0, 100);
  var now = new Date();
  return {
    pending: pending, history: history, balances: balances, ledger: ledger,
    settings: getSettings_(),
    prevMonth: prevMonth_(monthStr_(now)),
    currentMonth: monthStr_(now)
  };
}

function adminLeaveDecision_(actor, req) {
  return withLock_(function () {
    var id = str(req.id);
    var decision = str(req.decision); // 'approve' | 'reject'
    if (decision !== 'approve' && decision !== 'reject') throw apiError_('처리 값이 올바르지 않습니다.', 'BAD_REQUEST');
    var tLeave = readTable_(SHEETS.LEAVE);
    var lrow = null;
    for (var i = 0; i < tLeave.rows.length; i++) {
      if (str(tLeave.rows[i]['신청ID']) === id) { lrow = tLeave.rows[i]; break; }
    }
    if (!lrow) throw apiError_('신청 내역을 찾을 수 없습니다.', 'NOT_FOUND');
    if (str(lrow['상태']) !== '대기') throw apiError_('이미 처리된 신청입니다. (' + str(lrow['상태']) + ')', 'BAD_REQUEST');

    var stamp = stampStr_(new Date());
    var type = str(lrow['종류']);
    var days = toNum(lrow['일수']) || (type === '월차' ? 1 : 0.5);
    var leaveId = str(lrow['신청ID']);
    var empId = str(lrow['사번']);
    var empName = str(lrow['이름']);
    var useDate = cellDate_(lrow['사용일']);
    var leaveReason = str(lrow['사유']);

    if (decision === 'reject') {
      lrow['상태'] = '반려';
      lrow['처리자'] = actor.name;
      lrow['처리시각'] = stamp;
      lrow['반려사유'] = str(req.reason);
      updateRow_(tLeave.sheet, lrow['_row'], lrow);
      return { notice: { kind: 'ok', text: empName + '님의 ' + type + ' 신청을 반려했습니다.' } };
    }

    // 승인: 잔여 차감 + 이력 기록
    var tEmp = readTable_(SHEETS.EMP);
    var erow = findEmpRow_(tEmp, empId);
    if (!erow) throw apiError_('직원 계정을 찾을 수 없습니다: ' + empId, 'NOT_FOUND');
    var bal = round1(toNum(erow['잔여월차']));
    if (bal < days) {
      throw apiError_(empName + '님의 잔여 월차가 부족합니다. (잔여 ' + bal + '일 / 필요 ' + days + '일) — [직원별 잔여 월차]에서 먼저 조정해 주세요.', 'INSUFFICIENT_BALANCE');
    }
    var newBal = round1(bal - days);
    erow['잔여월차'] = newBal;
    updateRow_(tEmp.sheet, erow['_row'], erow);

    lrow['상태'] = '승인';
    lrow['처리자'] = actor.name;
    lrow['처리시각'] = stamp;
    updateRow_(tLeave.sheet, lrow['_row'], lrow);

    appendRow_(getSheet_(SHEETS.LEDGER), {
      '이력ID': 'U-' + leaveId,
      '일자': stamp.slice(0, 10),
      '사번': empId, '이름': empName,
      '구분': '휴가사용', '변동일수': -days,
      '적용월/사용일': useDate,
      '사유/참조': type + ' 승인 · ' + leaveReason,
      '처리자': actor.name, '등록시각': stamp
    });
    return { notice: { kind: 'ok', text: empName + '님의 ' + type + ' 신청을 승인했습니다. (잔여 ' + newBal + '일)' } };
  });
}

function adminAdjustLeave_(actor, req) {
  return withLock_(function () {
    var loginId = str(req.loginId);
    var delta = Number(req.delta);
    var reason = str(req.reason);
    if (!loginId) throw apiError_('직원을 선택해 주세요.', 'BAD_REQUEST');
    if (!isFinite(delta) || delta === 0) throw apiError_('조정 일수를 입력해 주세요. (예: +1, -0.5)', 'BAD_REQUEST');
    if (Math.abs(delta * 2 - Math.round(delta * 2)) > 1e-9) throw apiError_('조정 일수는 0.5일 단위로 입력해 주세요.', 'BAD_REQUEST');
    if (Math.abs(delta) > 30) throw apiError_('한 번에 30일을 넘게 조정할 수 없습니다.', 'BAD_REQUEST');
    if (!reason) throw apiError_('조정 사유를 입력해 주세요.', 'BAD_REQUEST');

    var tEmp = readTable_(SHEETS.EMP);
    var erow = findEmpRow_(tEmp, loginId);
    if (!erow) throw apiError_('직원 계정을 찾을 수 없습니다.', 'NOT_FOUND');
    var name = str(erow['이름']);
    var bal = round1(toNum(erow['잔여월차']));
    var newBal = round1(bal + delta);
    if (newBal < 0) throw apiError_('조정 후 잔여 월차가 0일 미만이 될 수 없습니다. (현재 ' + bal + '일)', 'BAD_REQUEST');
    erow['잔여월차'] = newBal;
    updateRow_(tEmp.sheet, erow['_row'], erow);

    var stamp = stampStr_(new Date());
    appendRow_(getSheet_(SHEETS.LEDGER), {
      '이력ID': 'M' + Utilities.formatDate(new Date(), TZ, 'yyyyMMddHHmmss') + Math.floor(Math.random() * 900 + 100),
      '일자': stamp.slice(0, 10),
      '사번': str(erow['사번']), '이름': name,
      '구분': '관리자조정', '변동일수': round1(delta),
      '적용월/사용일': '-',
      '사유/참조': reason,
      '처리자': actor.name, '등록시각': stamp
    });
    return { notice: { kind: 'ok', text: name + '님의 잔여 월차를 ' + (delta > 0 ? '+' : '') + delta + '일 조정했습니다. (' + bal + '일 → ' + newBal + '일)' } };
  });
}

/** 전월 개근 정산 공통 로직 */
function runMonthlyGrant_(month, actorName) {
  return withLock_(function () {
    if (!isValidMonth_(month)) throw apiError_('대상 월 형식이 올바르지 않습니다. (YYYY-MM)', 'BAD_REQUEST');
    var now = new Date();
    var curMonth = monthStr_(now);
    if (month >= curMonth) {
      throw apiError_('아직 끝나지 않은 달은 개근 정산할 수 없습니다. 지난달(전월 1일~말일)을 대상으로 합니다. (대상 ' + month + ')', 'BAD_REQUEST');
    }
    var settings = getSettings_();
    var grantDays = Number(settings.monthlyGrantDays) > 0 ? Number(settings.monthlyGrantDays) : 1;
    var holidaySet = {};
    str(settings.holidays).split(/[,\s]+/).forEach(function (d) { if (d) holidaySet[d] = true; });

    var emps = readTable_(SHEETS.EMP).rows.map(rowToEmp_).filter(function (e) { return e.status !== '비활성' && e.status !== '퇴사'; });
    var attDates = {};
    readTable_(SHEETS.ATT).rows.map(rowToRecord_).forEach(function (r) {
      if (r.date.slice(0, 7) === month && r.checkIn) attDates[r.loginId + '|' + r.date] = true;
    });
    var leaveDates = {};
    readTable_(SHEETS.LEAVE).rows.map(rowToLeave_).forEach(function (l) {
      if (l.date.slice(0, 7) === month && l.status === '승인') leaveDates[l.loginId + '|' + l.date] = true;
    });
    var ledgerT = readTable_(SHEETS.LEDGER);
    var already = {};
    ledgerT.rows.map(rowToLedger_).forEach(function (x) {
      if (x.kind === '개근월차' && x.applyMonth === month) already[x.loginId] = true;
    });

    var allDates = monthDates_(month);
    var tEmp = readTable_(SHEETS.EMP);
    var empRows = tEmp.rows;
    var granted = [], skipped = [];
    var stamp = stampStr_(now);

    emps.forEach(function (emp) {
      var hire = emp.hireDate && isValidDate_(emp.hireDate) ? emp.hireDate : '';
      var scheduled = allDates.filter(function (d) {
        if (d.dow === 0 || d.dow === 6) return false;      // 주말 제외
        if (holidaySet[d.date]) return false;               // 공휴일·휴무일 제외
        if (hire && d.date < hire) return false;            // 입사 전 제외
        return true;
      });
      if (!scheduled.length) { skipped.push({ loginId: emp.loginId, name: emp.name, reason: '대상 근무일 없음 (입사 전이거나 전월 휴무)' }); return; }
      if (already[emp.loginId]) { skipped.push({ loginId: emp.loginId, name: emp.name, reason: '이미 지급 완료 (' + month + ')' }); return; }
      var missed = [];
      scheduled.forEach(function (d) {
        var k = emp.loginId + '|' + d.date;
        if (!attDates[k] && !leaveDates[k]) missed.push(d.date);
      });
      if (missed.length) {
        var sample = missed.slice(0, 4).map(function (x) { return x.slice(5); }).join(', ');
        skipped.push({ loginId: emp.loginId, name: emp.name, reason: '결근 ' + missed.length + '일 (' + sample + (missed.length > 4 ? ' 외' : '') + ')' });
        return;
      }
      // 지급
      var ridx = findEmpRowIndex_(tEmp, emp.loginId);
      if (ridx < 0) { skipped.push({ loginId: emp.loginId, name: emp.name, reason: '직원 행을 찾을 수 없음' }); return; }
      var row = empRows[ridx];
      var bal = round1(toNum(row['잔여월차']));
      var newBal = round1(bal + grantDays);
      row['잔여월차'] = newBal;
      updateRow_(tEmp.sheet, row['_row'], row);

      appendRow_(getSheet_(SHEETS.LEDGER), {
        '이력ID': 'G-' + month + '-' + emp.loginId,
        '일자': stamp.slice(0, 10),
        '사번': emp.loginId, '이름': emp.name,
        '구분': '개근월차', '변동일수': grantDays,
        '적용월/사용일': month,
        '사유/참조': month + ' 개근 (근무일 ' + scheduled.length + '일 출근·휴가)',
        '처리자': actorName, '등록시각': stamp
      });
      granted.push({ loginId: emp.loginId, name: emp.name, days: grantDays, balance: newBal });
    });

    return {
      month: month, grantDays: grantDays, granted: granted, skipped: skipped,
      notice: { kind: 'ok', text: month + ' 개근 정산: ' + granted.length + '명 지급(+' + grantDays + '일) · ' + skipped.length + '명 제외' }
    };
  });
}

function adminGrantMonthly_(actor, req) {
  var month = str(req.month);
  if (!month) month = prevMonth_(monthStr_(new Date()));
  if (!isValidMonth_(month)) throw apiError_('대상 월 형식이 올바르지 않습니다. (YYYY-MM)', 'BAD_REQUEST');
  return runMonthlyGrant_(month, actor.name + '(수동)');
}

function adminEmployees_(req) {
  var emps = readTable_(SHEETS.EMP).rows.map(rowToEmp_);
  return {
    employees: emps.map(function (e) {
      var p = publicEmp_(e);
      p.hasPassword = !!e._pwHash;
      return p;
    }),
    settings: getSettings_()
  };
}

function adminSaveEmployee_(actor, req) {
  return withLock_(function () {
    var mode = str(req.mode) === 'update' ? 'update' : 'create';
    var loginId = str(req.loginId).toLowerCase();
    var name = str(req.name);
    var role = normRole_(req.role);
    var dept = str(req.dept);
    var hireDate = cellDate_(req.hireDate);
    var phone = str(req.phone);
    var status = str(req.status) || '재직';
    var note = str(req.note);
    var nowStamp = stampStr_(new Date());
    var tEmp = readTable_(SHEETS.EMP);

    if (mode === 'create') {
      if (!/^[a-z0-9._-]{2,20}$/.test(loginId)) throw apiError_('사번(아이디)은 영문 소문자·숫자·._- 로 2~20자로 입력해 주세요.', 'BAD_REQUEST');
      if (!name) throw apiError_('이름을 입력해 주세요.', 'BAD_REQUEST');
      if (findEmpRow_(tEmp, loginId)) throw apiError_('이미 사용 중인 사번(아이디)입니다: ' + loginId, 'DUPLICATE');
      if (hireDate && !isValidDate_(hireDate)) throw apiError_('입사일 형식이 올바르지 않습니다. (YYYY-MM-DD)', 'BAD_REQUEST');
      if (!hireDate) hireDate = dateStr_(new Date());

      var initLeave = req.initialLeave === undefined || req.initialLeave === null || req.initialLeave === '' ? 0 : Number(req.initialLeave);
      if (!isFinite(initLeave) || initLeave < 0 || initLeave > 99) throw apiError_('초기 월차는 0~99 사이 숫자로 입력해 주세요.', 'BAD_REQUEST');
      initLeave = round1(initLeave);

      var pw = String(req.password === undefined || req.password === null ? '' : req.password);
      if (pw && (pw.length < 4 || pw.length > 40)) throw apiError_('비밀번호는 4자 이상 40자 이하로 입력해 주세요.', 'BAD_REQUEST');

      appendRow_(tEmp.sheet, {
        '사번': loginId, '이름': name, '역할': roleLabel_(role), '부서/직책': dept,
        '입사일': hireDate, '연락처': phone, '상태': status,
        '비밀번호해시': pw ? makePwHash_(pw) : '', '잔여월차': initLeave,
        '비밀번호변경시각': pw ? Date.now() : 0, '등록시각': nowStamp, '비고': note
      });
      if (initLeave > 0) {
        appendRow_(getSheet_(SHEETS.LEDGER), {
          '이력ID': 'I' + Utilities.formatDate(new Date(), TZ, 'yyyyMMddHHmmss') + Math.floor(Math.random() * 900 + 100),
          '일자': nowStamp.slice(0, 10), '사번': loginId, '이름': name,
          '구분': '초기지급', '변동일수': initLeave, '적용월/사용일': '-',
          '사유/참조': '신규 직원 등록 시 초기 월차 부여', '처리자': actor.name, '등록시각': nowStamp
        });
      }
      return { notice: { kind: 'ok', text: name + '(' + loginId + ') 직원을 추가했습니다.' + (pw ? '' : ' 비밀번호는 [비밀번호 초기화]로 설정해 주세요.') } };
    }

    // update
    var row = findEmpRow_(tEmp, loginId);
    if (!row) throw apiError_('직원을 찾을 수 없습니다: ' + loginId, 'NOT_FOUND');
    if (!name) throw apiError_('이름을 입력해 주세요.', 'BAD_REQUEST');
    if (hireDate && !isValidDate_(hireDate)) throw apiError_('입사일 형식이 올바르지 않습니다. (YYYY-MM-DD)', 'BAD_REQUEST');

    var targetIsAdminActive = normRole_(row['역할']) === 'admin' && isActiveRow_(row);
    var willBeAdminActive = role === 'admin' && status !== '비활성' && status !== '퇴사';
    if (targetIsAdminActive && !willBeAdminActive) {
      var activeAdmins = tEmp.rows.filter(function (r) { return normRole_(r['역할']) === 'admin' && isActiveRow_(r); });
      if (activeAdmins.length <= 1) throw apiError_('활성 관리자가 최소 1명은 있어야 합니다. 다른 관리자를 먼저 지정해 주세요.', 'BAD_REQUEST');
      if (String(actor.loginId).toLowerCase() === loginId) throw apiError_('본인 계정의 관리자 권한이나 재직 상태는 해제할 수 없습니다.', 'BAD_REQUEST');
    }
    row['이름'] = name;
    row['역할'] = roleLabel_(role);
    row['부서/직책'] = dept;
    row['입사일'] = hireDate || cellDate_(row['입사일']);
    row['연락처'] = phone;
    row['상태'] = status;
    if (req.note !== undefined) row['비고'] = note;
    updateRow_(tEmp.sheet, row['_row'], row);
    return { notice: { kind: 'ok', text: name + '(' + loginId + ') 직원 정보를 수정했습니다.' } };
  });
}

function genTempPassword_() {
  var u = Utilities.getUuid().replace(/-/g, '');
  var chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  var out = '';
  for (var i = 0; i < 8; i++) {
    out += chars.charAt(parseInt(u.substr(i * 2, 2), 16) % chars.length);
  }
  return out;
}

function adminResetPassword_(actor, req) {
  return withLock_(function () {
    var loginId = str(req.loginId).toLowerCase();
    var tEmp = readTable_(SHEETS.EMP);
    var row = findEmpRow_(tEmp, loginId);
    if (!row) throw apiError_('직원을 찾을 수 없습니다.', 'NOT_FOUND');
    var provided = String(req.newPassword === undefined || req.newPassword === null ? '' : req.newPassword).trim();
    if (provided && (provided.length < 4 || provided.length > 40)) {
      throw apiError_('새 비밀번호는 4자 이상 40자 이하로 입력해 주세요.', 'BAD_REQUEST');
    }
    var pw = provided || genTempPassword_();
    row['비밀번호해시'] = makePwHash_(pw);
    row['비밀번호변경시각'] = Date.now();
    updateRow_(tEmp.sheet, row['_row'], row);
    var nm = str(row['이름']);
    return {
      notice: { kind: 'ok', text: nm + '(' + loginId + ')님의 비밀번호를 ' + (provided ? '지정한 값으로' : '임시 비밀번호로') + ' 초기화했습니다. 기존 로그인 세션은 해제됩니다.' },
      tempPassword: provided ? '' : pw,
      loginId: loginId, name: nm
    };
  });
}

function validateSettings_(input) {
  var cur = getSettings_();
  var out = {};
  Object.keys(DEFAULT_SETTINGS).forEach(function (k) { out[k] = cur[k]; });
  ['workStart', 'workEnd', 'overtimeStart', 'halfDayAmStart', 'halfDayPmEnd'].forEach(function (k) {
    if (input[k] !== undefined) {
      var v = normHM_(input[k]);
      if (!v) throw apiError_('시간 형식이 올바르지 않습니다: ' + k + ' (HH:MM)', 'BAD_REQUEST');
      out[k] = v;
    }
  });
  if (normHM_(out.workStart) >= normHM_(out.workEnd)) throw apiError_('출근 기준 시각은 퇴근 기준 시각보다 빨라야 합니다.', 'BAD_REQUEST');
  if (normHM_(out.overtimeStart) <= normHM_(out.workEnd)) throw apiError_('야근 알림 시작 시각은 퇴근 기준 시각보다 뒤여야 합니다. (기본 18:00 → 18:01)', 'BAD_REQUEST');
  if (input.monthlyGrantDays !== undefined) {
    var d = Number(input.monthlyGrantDays);
    if (!isFinite(d) || d <= 0 || d > 5) throw apiError_('개근 월차 부여 일수는 0보다 크고 5 이하로 입력해 주세요.', 'BAD_REQUEST');
    out.monthlyGrantDays = String(round1(d));
  }
  if (input.holidays !== undefined) {
    var toks = String(input.holidays || '').split(/[,\s]+/).map(function (x) { return x.trim(); }).filter(function (x) { return !!x; });
    var bad = toks.filter(function (x) { return !isValidDate_(x); });
    if (bad.length) throw apiError_('공휴일 형식이 올바르지 않습니다: ' + bad[0] + ' (YYYY-MM-DD)', 'BAD_REQUEST');
    out.holidays = toks.join(',');
  }
  if (input.companyName !== undefined) {
    var cn = str(input.companyName);
    if (!cn) throw apiError_('회사명을 입력해 주세요.', 'BAD_REQUEST');
    out.companyName = cn;
  }
  return out;
}

function adminUpdateSettings_(actor, req) {
  return withLock_(function () {
    var out = validateSettings_(req.settings || {});
    saveSettings_(out);
    return { settings: getSettings_(), notice: { kind: 'ok', text: '근무 기준 설정을 저장했습니다.' } };
  });
}

// ============================================================================
// 8. 공통 응답
// ============================================================================

function ok_(data) { return { ok: true, data: data || {} }; }
function fail_(message, code) { return { ok: false, error: String(message || '요청을 처리하지 못했습니다.'), code: code || '' }; }
function apiError_(message, code) {
  var e = new Error(message);
  e.api = true;
  e.code = code || '';
  return e;
}
function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

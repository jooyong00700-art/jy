/**
 * ============================================================================
 * 주식회사 윙 (WING) — 근태·월차 관리 Google Apps Script 백엔드
 * ============================================================================
 * 사용할 시트(자동 생성): 직원목록 · 출퇴근기록 · 휴가신청 · 월차부여이력 · 설정 · 1주년정산 · 근태수정요청 · 공지사항
 * (3.0 추가) 출퇴근기록에 IP주소·IP판정·위치좌표·위치판정·비고 열이 자동으로 추가됩니다. 기존 시트는 그대로 두고 열만 뒤에 붙습니다.
 * (3.0 추가) 부정 출퇴근 방지(사내 IP·GPS), 출퇴근 수정 요청/승인, 월별 출근부·실근무시간(점심 자동 차감), 휴가 세분화(연차·반반차·특별휴가), 사내 공지사항, 연차 사용 촉진.
 *
 * ▶ 휴가 규칙 (실무 시트 기준)
 *   · 입사 1년 미만: 입사일 응당일(매월 같은 날) 기준 1~11회차, 회차별 1개월 개근 시 월차 +1 (최대 11일)
 *   · 1주년: 1년 미만 월차 사용기한 종료(남은 일수 = 정산 대상) + 15일 연차 발생
 *   · 사용일이 1주년 전이면 1년 미만 월차, 1주년 당일 이후면 15일 연차에서 차감
 *   · 승인된 미래 휴가는 '예정'으로 따로 표시 (현재 잔여 / 예정 반영 후 잔여)
 *
 * ▶ 최초 설정 (구글 시트에서 실행)
 *   1) 구글 스프레드시트를 하나 만들고 [확장 프로그램] > [Apps Script] 를 엽니다.
 *   2) 이 파일 전체를 Code.gs 에 붙여넣고 저장합니다.
 *   3) 함수 목록에서 `setupSheets` 를 선택해 실행 → 권한 승인 → 관리자 비밀번호 입력.
 *      (시트 6개 자동 생성 + 관리자 계정 admin + 직원 템플릿 wing01~wing09 생성)
 *   4) [배포] > [새 배포] > 유형: 웹 앱
 *        · 설명: WING 근태 API
 *        · 다음 사용자로 실행: 나
 *        · 액세스 권한: anyone (Anyone with the link)
 *      → 웹 앱 URL(https://script.google.com/macros/s/..../exec) 복사.
 *   5) attendance.html 의 [?api=웹앱URL] 링크 또는 화면의 [API 주소 설정]에 붙여넣어 연결.
 *   6) (선택) 개근 월차·1주년 연차 자동 지급: 함수 `installMonthlyTrigger` 를 한 번 실행하면
 *      매일 오전 9~10시에 그날 도래한 회차(직원별 입사일 응당일)와 1주년 연차를 자동 지급하는 트리거가 등록됩니다.
 *
 * ▶ 수정 후에는 [배포] > [배포 관리] > 수정(연필) > 버전: 새 버전 > 배포 로
 *   다시 배포해야 웹 앱 URL에 반영됩니다.
 * ============================================================================
 */

var VERSION = '3.0.0';
var TZ = 'Asia/Seoul';
var TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 자동 로그인 30일

var SHEETS = {
  EMP: '직원목록',
  ATT: '출퇴근기록',
  LEAVE: '휴가신청',
  LEDGER: '월차부여이력',
  SET: '설정',
  ANNIV: '1주년정산',
  CORR: '근태수정요청',
  NOTICE: '공지사항'
};

var HEADERS = {
  EMP: ['사번', '이름', '역할', '부서/직책', '입사일', '연락처', '상태', '비밀번호해시', '잔여월차', '비밀번호변경시각', '등록시각', '비고'],
  ATT: ['기록ID', '날짜', '사번', '이름', '출근시각', '출근판정', '출근사유', '퇴근시각', '퇴근판정', '퇴근사유', '근무시간(분)', '등록시각', '수정시각', 'IP주소', 'IP판정', '위치좌표', '위치판정', '비고'],
  LEAVE: ['신청ID', '신청시각', '사번', '이름', '종류', '일수', '사용일', '사유', '상태', '처리자', '처리시각', '반려사유'],
  LEDGER: ['이력ID', '일자', '사번', '이름', '구분', '변동일수', '적용월/사용일', '사유/참조', '처리자', '등록시각'],
  SET: ['항목', '값', '설명'],
  ANNIV: ['사번', '이름', '1주년', '정산상태', '비고', '수정시각', '수정자'],
  CORR: ['요청ID', '신청시각', '사번', '이름', '대상날짜', '기존출근', '기존퇴근', '요청출근', '요청퇴근', '사유', '상태', '처리자', '처리시각', '반려사유'],
  NOTICE: ['공지ID', '작성시각', '작성자', '제목', '내용', '중요', '상태', '수정시각']
};

var DEFAULT_SETTINGS = {
  companyName: '주식회사 윙',
  workStart: '10:00',        // 출근 정상 기준 (10:01~ 지각)
  workEnd: '18:00',          // 퇴근 정상 기준 (18:00 정시까지 정상, 이전은 조퇴)
  overtimeStart: '18:01',    // 이 시각부터 '야근사유' 필수
  halfDayAmStart: '14:00',   // 오전반차 승인일 출근 정상 기준
  halfDayPmEnd: '14:00',     // 오후반차 승인일 퇴근 정상 기준
  monthlyGrantDays: '1',     // 개근 시 지급 월차 일수
  annualGrantDays: '15',     // 1주년(이후 매년) 발생 연차 일수
  holidays: '',              // 개근 계산에서 제외할 공휴일·휴무일 (YYYY-MM-DD,쉼표)
  allowedIps: '',            // 사내 공인 IP 목록 (쉼표 구분, 비우면 IP 제한 없음, * 와일드카드 가능)
  accessMode: 'log',         // 'log' = 허용하되 비고에 외부/재택 기록 / 'block' = IP·위치 미일치 시 차단
  geoEnabled: '0',           // '1' 이면 브라우저 GPS 위치 확인·기록
  geoLat: '',                // 사무실 위도
  geoLng: '',                // 사무실 경도
  geoRadius: '150',          // GPS 허용 반경(m)
  lunchEnabled: '1',         // 점심시간 자동 차감 사용
  lunchMinMinutes: '270',    // 총 근무가 이 시간(분) 이상이면 점심 차감
  lunchDeductMinutes: '60',  // 차감할 점심시간(분)
  promotionDays: '60'        // 연차 사용 촉진 알림 D-N
};
var SETTING_DESC = {
  companyName: '화면에 표시할 회사명',
  workStart: '출근 정상 기준 시각. 이 시각(분)까지 정상, 이후는 지각 사유 필수',
  workEnd: '퇴근 정상 기준 시각. 이 시각 전 퇴근은 조퇴 사유 필수',
  overtimeStart: '이 시각 이후 퇴근 시 야근 사유 필수 (workEnd보다 뒤여야 함)',
  halfDayAmStart: '오전반차 승인일의 출근 정상 기준 시각',
  halfDayPmEnd: '오후반차 승인일의 퇴근 정상 기준 시각',
  monthlyGrantDays: '1년 미만 1개월 개근 시 부여할 월차 일수 (기본 1일)',
  annualGrantDays: '1주년(이후 매년) 발생하는 연차 일수 (기본 15일)',
  holidays: '개근 정산에서 제외할 공휴일·휴무일 (YYYY-MM-DD, 쉼표로 구분)',
  allowedIps: '사내 공인 IP 목록. 비우면 IP 제한 없음. * 와일드카드 가능 (예: 203.0.113.*)',
  accessMode: 'log = 허용하되 비고에 외부/재택 기록, block = IP·위치 미일치 시 출퇴근 차단',
  geoEnabled: '1 이면 출퇴근 시 브라우저 GPS 위치를 받아 허용 반경과 비교',
  geoLat: '사무실 위도',
  geoLng: '사무실 경도',
  geoRadius: 'GPS 허용 반경(m)',
  lunchEnabled: '1 이면 총 근무가 lunchMinMinutes 이상일 때 lunchDeductMinutes 자동 차감',
  lunchMinMinutes: '점심 차감 기준 총 근무시간(분). 기본 270분(4시간 30분)',
  lunchDeductMinutes: '차감할 점심시간(분). 기본 60분',
  promotionDays: '연차 사용기한 만료 D-N 전부터 사용 촉진 알림 표시 (기본 60일)'
};

var LEAVE_TYPES = ['월차', '연차', '오전반차', '오후반차', '반반차', '무급', '특별휴가'];
var ANNIV_STATUSES = ['없음', '확인 필요', '정산 완료', '1주년 이후 확인'];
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
    case 'myMonthly': return ok_(doMyMonthly_(emp, req));
    case 'requestCorrection': return ok_(doRequestCorrection_(emp, req));
    case 'cancelCorrection': return ok_(doCancelCorrection_(emp, req));
    default: break;
  }

  // 승인/반려 액션(approveCorrection·rejectCorrection)은 admin 접두사 없이도 관리자만 허용
  if (action === 'approveCorrection' || action === 'rejectCorrection') {
    if (!isAdmin_(emp)) throw apiError_('관리자 권한이 필요합니다.', 'FORBIDDEN');
    return ok_(action === 'approveCorrection' ? adminApproveCorrection_(emp, req) : adminRejectCorrection_(emp, req));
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
      case 'adminGrantCycle': return ok_(adminGrantMonthly_(emp, req));
      case 'adminAddLeave': return ok_(adminAddLeave_(emp, req));
      case 'adminAnniversaryStatus': return ok_(adminAnniversaryStatus_(emp, req));
      case 'adminEmployees': return ok_(adminEmployees_(req));
      case 'adminSaveEmployee': return ok_(adminSaveEmployee_(emp, req));
      case 'adminResetPassword': return ok_(adminResetPassword_(emp, req));
      case 'adminUpdateSettings': return ok_(adminUpdateSettings_(emp, req));
      case 'adminCorrections': return ok_(adminCorrections_(req));
      case 'adminNotices': return ok_(adminNotices_(req));
      case 'adminSaveNotice': return ok_(adminSaveNotice_(emp, req));
      case 'adminDeleteNotice': return ok_(adminDeleteNotice_(emp, req));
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

  // 1) 시트 8개 + 헤더 (기존 시트는 빠진 헤더 열을 뒤에 붙여 자동 업그레이드)
  var created = [];
  [SHEETS.EMP, SHEETS.ATT, SHEETS.LEAVE, SHEETS.LEDGER, SHEETS.SET, SHEETS.ANNIV, SHEETS.CORR, SHEETS.NOTICE].forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (!sh) {
      sh = ss.insertSheet(name);
      created.push(name);
    }
    var headers = HEADERS[keyOfSheet_(name)];
    var firstCols = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getValues()[0].map(function (v) { return String(v).trim(); }).filter(function (v) { return v !== ''; });
    if (firstCols.length === 0) {
      sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    } else {
      var missing = headers.filter(function (h) { return firstCols.indexOf(h) < 0; });
      if (missing.length) {
        var lastCol = Math.max(sh.getLastColumn(), firstCols.length);
        sh.getRange(1, lastCol + 1, 1, missing.length).setValues([missing]);
      }
    }
    // 헤더 서식
    var headRange = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), headers.length));
    headRange.setFontWeight('bold');
    headRange.setBackground('#00A833');
    headRange.setFontColor('#FFFFFF');
    headRange.setVerticalAlignment('middle');
    sh.setFrozenRows(1);
    // 날짜가 Date 객체로 자동 변환되지 않도록 전체를 텍스트 서식으로
    try {
      sh.getRange(1, 1, Math.max(sh.getMaxRows(), 1000), Math.max(sh.getLastColumn(), headers.length)).setNumberFormat('@');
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
    '\n(선택) 매일 자동 개근·1주년 정산: 함수 installMonthlyTrigger 를 한 번 실행.';
  Logger.log(msg);
  if (ui) { try { ui.alert(msg); } catch (e4) { /* 무시 */ } }
  return msg;
}

/**
 * (선택) 매일 오전 9~10시에 그날 도래한 개근 월차 회차와 1주년 연차를 자동 지급하는 트리거 등록.
 * 회차 발생일이 직원마다 입사일 응당일로 다르기 때문에 매일 확인합니다.
 * 함수 목록에서 한 번 실행해 주세요.
 */
function installMonthlyTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function (t) {
    if (t.getHandlerFunction() === 'grantMonthlyLeave') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('grantMonthlyLeave')
    .timeBased()
    .everyDays(1)
    .atHour(9)
    .nearMinute(0)
    .create();
  var msg = '✅ 매일 오전 9시경 개근 월차(입사일 응당일 회차)와 1주년 연차를 자동 지급하는 트리거를 등록했습니다.';
  Logger.log(msg);
  return msg;
}

/**
 * (시간 기반 트리거 전용 / 수동 실행 가능) 오늘 도래한 회차·1주년을 확인해 자동 부여합니다.
 */
function grantMonthlyLeave() {
  var res = runGrantCycle_('자동(트리거)');
  Logger.log('개근·연차 정산 ' + res.asOf + ': 월차 ' + res.granted.length + '건 / 연차 ' + res.anniversary.length + '건 / 제외 ' + res.skipped.length);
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
  if (name === SHEETS.ANNIV) return 'ANNIV';
  if (name === SHEETS.CORR) return 'CORR';
  if (name === SHEETS.NOTICE) return 'NOTICE';
  return 'SET';
}

var _ensuredSheets = {};
/**
 * 시트를 가져오고, 없으면 헤더와 함께 만들고, 기존 시트에 빠진 헤더 열(3.0 추가분)이 있으면 뒤에 붙입니다.
 */
function ensureSheet_(name) {
  var ss = getSS_();
  var sh = ss.getSheetByName(name);
  var key = keyOfSheet_(name);
  var headers = HEADERS[key] || [];
  if (!sh) {
    sh = ss.insertSheet(name);
    if (headers.length) {
      sh.getRange(1, 1, 1, headers.length).setValues([headers]);
      sh.setFrozenRows(1);
      try { sh.getRange(1, 1, Math.max(sh.getMaxRows(), 1000), headers.length).setNumberFormat('@'); } catch (e) {}
    }
    _ensuredSheets[name] = true;
    return sh;
  }
  if (!_ensuredSheets[name] && headers.length) {
    var lastCol = Math.max(sh.getLastColumn(), 1);
    var cur = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (v) { return String(v).trim(); });
    var missing = headers.filter(function (h) { return cur.indexOf(h) < 0; });
    if (missing.length) {
      var startCol = Math.max(lastCol, cur.length) + 1;
      // 마지막 열 뒤에 빈 열이 끼어 있으면 첫 빈 칸부터
      var firstBlank = -1;
      for (var i = 0; i < cur.length; i++) { if (cur[i] === '') { firstBlank = i + 1; break; } }
      if (firstBlank > 0) startCol = firstBlank;
      sh.getRange(1, startCol, 1, missing.length).setValues([missing]);
      try { sh.getRange(1, 1, Math.max(sh.getMaxRows(), 1000), Math.max(sh.getLastColumn(), headers.length)).setNumberFormat('@'); } catch (e2) {}
    }
    _ensuredSheets[name] = true;
  }
  return sh;
}

function getSheet_(name) {
  return ensureSheet_(name);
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
function round1(n) { return Math.round(Number(n) * 100) / 100; }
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
// 3-1. 연차 규칙 엔진 (attendance.html 과 동일 코드)
// ============================================================================

/* ============================================================================
   연차 규칙 엔진 — attendance-Code.gs 와 attendance.html 이 같은 코드를 씁니다.
   · 입사 1년 미만 : 입사일 응당일(매월 같은 날) 기준 1~11회차, 회차별 1개월 개근 시 월차 +1 (최대 11일)
   · 1주년        : 1년 미만 월차 사용기한 종료(남은 일수 = 정산 대상) + 15일 연차 발생
                    (15일 연차 사용기한 = 1주년 ~ 다음 해 1주년 전날)
   · 차감 규칙    : 사용일이 1주년 전이면 1년 미만 월차, 1주년 당일 이후면 해당 연차연도에서 차감
   · 예정 휴가    : 승인된 휴가 중 사용일이 오늘 이후면 '예정'으로 따로 집계
   ============================================================================ */
var ENG_MAX_MONTHLY = 11;
var ENG_DEFAULT_ANNUAL = 15;
var ENG_TYPE_DAYS = { '월차': 1, '연차': 1, '오전반차': 0.5, '오후반차': 0.5, '반반차': 0.25, '무급': 0, '특별휴가': 0 };

function engPad(n) { n = Number(n); return (n < 10 ? '0' : '') + n; }
function engRound1(n) { return Math.round(Number(n) * 100) / 100; }
function engParseDate(s) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s === undefined || s === null ? '' : s).trim());
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}
function engFmtDate(ms) {
  var d = new Date(ms);
  return d.getUTCFullYear() + '-' + engPad(d.getUTCMonth() + 1) + '-' + engPad(d.getUTCDate());
}
function engAddDays(s, n) {
  var ms = engParseDate(s);
  if (ms === null) return '';
  return engFmtDate(ms + Number(n) * 86400000);
}
/** n년 뒤 같은 날 (그 달에 없는 날짜면 말일로 보정: 2/29 → 2/28) */
function engAddYears(s, n) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return '';
  var y = Number(m[1]) + Number(n), mo = Number(m[2]), d = Number(m[3]);
  var last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (d > last) d = last;
  return y + '-' + engPad(mo) + '-' + engPad(d);
}
/** n개월 뒤 같은 날 (그 달에 없는 날짜면 말일로 보정) */
function engAddMonths(s, n) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return '';
  var y = Number(m[1]), mo = Number(m[2]) - 1 + Number(n), d = Number(m[3]);
  y += Math.floor(mo / 12);
  mo = ((mo % 12) + 12) % 12;
  var last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  if (d > last) d = last;
  return y + '-' + engPad(mo + 1) + '-' + engPad(d);
}
function engAnniversary(hire, n) { return engAddYears(hire, n); }
function engDow(s) { var ms = engParseDate(s); return ms === null ? -1 : new Date(ms).getUTCDay(); }
function engIsWeekday(s) { var w = engDow(s); return w >= 1 && w <= 5; }
function engTypeDays(type, days) {
  if (type === '무급' || type === '특별휴가') return 0;
  var d = Number(days);
  if (isFinite(d) && d > 0) return engRound1(d);
  var t = ENG_TYPE_DAYS[type];
  return t === undefined ? 1 : t;
}
/** 1년 미만 월차 1~11회차 (기간·발생 예정일) */
function engRounds(hire) {
  var out = [];
  if (engParseDate(hire) === null) return out;
  for (var k = 1; k <= ENG_MAX_MONTHLY; k++) {
    var due = engAddMonths(hire, k);
    out.push({ round: k, start: engAddMonths(hire, k - 1), end: engAddDays(due, -1), due: due });
  }
  return out;
}
/** 사용일이 속한 bucket: 1주년 전 '월차' / 1주년 이후 '연차' */
function engBucket(hire, date) {
  if (engParseDate(hire) === null || engParseDate(date) === null) return '월차';
  return date < engAnniversary(hire, 1) ? '월차' : '연차';
}
/** date 가 몇 년차 연차 기간인지 (1주년=1) */
function engAnnualYear(hire, date) {
  if (engParseDate(hire) === null || engParseDate(date) === null) return 0;
  if (date < engAnniversary(hire, 1)) return 0;
  var y = Number(date.slice(0, 4));
  for (var n = 1; n <= 80; n++) {
    var s = engAnniversary(hire, n);
    if (date < s) continue;
    var e = engAddDays(engAnniversary(hire, n + 1), -1);
    if (date <= e) return n;
  }
  return 0;
}
/** 원장 행의 bucket: 'M'(1년 미만 월차) / 'A'(연차) / ''(집계 제외) */
function engLedgerBucket(x) {
  var k = String((x && x.kind) || '');
  if (k === '개근월차') return 'M';
  if (k === '연차부여' || k === '1주년연차') return 'A';
  if (k === '초기지급' || k === '관리자조정' || k === '정산조정') {
    return /^\[연차\]/.test(String((x && x.memo) || '')) ? 'A' : 'M';
  }
  return '';
}
function engLedgerDate(x) {
  var ap = String((x && x.applyMonth) || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(ap)) return ap;
  var d = String((x && x.date) || '');
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : '';
}
/**
 * 직원 1명의 휴가 현황 계산.
 * emp  : { loginId, name, hireDate }
 * leaves: [{ loginId, type, days, date, status }]
 * ledger: [{ loginId, kind, delta, applyMonth, date, memo }]
 * opts  : { today, annualDays, attendance: { 'YYYY-MM-DD': true } , holidays: {'YYYY-MM-DD':true} }
 */
function engSummary(emp, leaves, ledger, opts) {
  opts = opts || {};
  var today = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.today || '')) ? opts.today : engFmtDate(Date.now());
  var annualDays = Number(opts.annualDays) > 0 ? Number(opts.annualDays) : ENG_DEFAULT_ANNUAL;
  var hire = String((emp && emp.hireDate) || '');
  var loginId = String((emp && emp.loginId) || '');
  var out = {
    loginId: loginId, name: String((emp && emp.name) || ''), hireDate: hire, firstAnniv: '',
    annualDays: annualDays, monthlyCap: ENG_MAX_MONTHLY, today: today,
    monthly: { granted: 0, used: 0, remaining: 0, scheduled: 0, afterScheduled: 0, rounds: [] },
    annual: { granted: 0, used: 0, remaining: 0, scheduled: 0, afterScheduled: 0, start: '', expiry: '', years: [] },
    usableNow: 0, usableAfter: 0, usableBucket: '월차', usableLabel: '1년 미만 월차',
    usableAfterLabel: '', scheduledTotal: 0, settlementDays: 0, expiredDays: 0,
    horizon: today, projected: 0, nextDue: null, error: ''
  };
  if (engParseDate(hire) === null) { out.error = '입사일 없음'; return out; }
  var a1 = engAnniversary(hire, 1);
  out.firstAnniv = a1;
  var holi = opts.holidays || {};

  var myLeaves = [];
  (leaves || []).forEach(function (l) {
    if (l && String(l.loginId) === loginId && String(l.status) === '승인') myLeaves.push(l);
  });
  var myLedger = [];
  (ledger || []).forEach(function (x) { if (x && String(x.loginId) === loginId) myLedger.push(x); });

  // --- 부여 이력 ---
  var monthlyGrants = [];   // { date(적용일), delta }
  var annualFlags = {};     // n → true (연차부여 이력)
  var annualAdjust = {};    // n → delta (관리자 조정 등 가산)
  myLedger.forEach(function (x) {
    var b = engLedgerBucket(x);
    if (!b) return;
    var eff = engLedgerDate(x);
    var delta = Number(x.delta) || 0;
    if (b === 'M') {
      if (eff) monthlyGrants.push({ date: eff, delta: engRound1(delta) });
    } else {
      var n = engAnnualYear(hire, eff || today) || 1;
      if (String(x.kind) === '연차부여' || String(x.kind) === '1주년연차') annualFlags[n] = true;
      if (String(x.kind) === '관리자조정' || String(x.kind) === '정산조정' || String(x.kind) === '초기지급') {
        annualAdjust[n] = engRound1((annualAdjust[n] || 0) + delta);
      }
    }
  });

  // --- 사용/예정 ---
  var usage = [];
  myLeaves.forEach(function (l) {
    var days = engTypeDays(l.type, l.days);
    if (days > 0 && engParseDate(l.date) !== null) usage.push({ date: l.date, days: days, type: l.type });
  });
  var scheduled = usage.filter(function (u) { return u.date > today; });
  var horizon = today;
  scheduled.forEach(function (u) { if (u.date > horizon) horizon = u.date; });
  out.horizon = horizon;
  out.scheduledTotal = engRound1(scheduled.reduce(function (a, u) { return a + u.days; }, 0));

  function monthlyGrantedAt(asOf) {
    var g = 0;
    monthlyGrants.forEach(function (x) { if (x.date <= asOf) g += x.delta; });
    // 예정 반영(개근 가정): 오늘 이후 도래하는 회차는 지급될 것으로 보고 더한다.
    if (asOf > today) {
      engRounds(hire).forEach(function (r) {
        if (r.due <= today || r.due > asOf) return;
        var recorded = false;
        monthlyGrants.forEach(function (x) { if (x.date === r.due) recorded = true; });
        if (!recorded) g += 1;
      });
    }
    return engRound1(g);
  }
  function monthlyUsedAt(asOf) {
    var u = 0;
    usage.forEach(function (x) { if (x.date < a1 && x.date <= asOf) u += x.days; });
    return engRound1(u);
  }
  function annualUsedAt(asOf, year) {
    var u = 0;
    usage.forEach(function (x) {
      if (x.date < a1 || x.date > asOf) return;
      if (year && engAnnualYear(hire, x.date) !== year) return;
      u += x.days;
    });
    return engRound1(u);
  }
  function annualGranted(year) { return engRound1(annualDays + (annualAdjust[year] || 0)); }
  function usableAt(asOf) {
    if (asOf < a1) {
      return { bucket: '월차', label: '1년 미만 월차', days: engRound1(Math.max(0, monthlyGrantedAt(asOf) - monthlyUsedAt(asOf))) };
    }
    var y = engAnnualYear(hire, asOf) || 1;
    return { bucket: '연차', label: annualDays + '일 연차', days: engRound1(Math.max(0, annualGranted(y) - annualUsedAt(asOf, y))) };
  }

  // --- 현재 값 ---
  var mg = monthlyGrantedAt(today);
  var mu = monthlyUsedAt(today);
  var mSched = engRound1(scheduled.filter(function (u) { return u.date < a1; }).reduce(function (a, u) { return a + u.days; }, 0));
  out.monthly.granted = mg;
  out.monthly.used = mu;
  out.monthly.remaining = engRound1(mg - mu);
  out.monthly.scheduled = mSched;
  out.monthly.afterScheduled = (horizon < a1) ? usableAt(horizon).days : out.monthly.remaining;

  var curYear = (today >= a1) ? (engAnnualYear(hire, today) || 1) : 0;
  var annualSchedAll = engRound1(scheduled.filter(function (u) { return u.date >= a1; }).reduce(function (a, u) { return a + u.days; }, 0));
  out.annual.scheduled = annualSchedAll;
  if (curYear) {
    out.annual.granted = annualGranted(curYear);
    out.annual.used = annualUsedAt(today, curYear);
    out.annual.remaining = engRound1(out.annual.granted - out.annual.used);
    out.annual.start = engAnniversary(hire, curYear);
    out.annual.expiry = engAddDays(engAnniversary(hire, curYear + 1), -1);
    var schedCur = engRound1(scheduled.filter(function (u) {
      return u.date >= a1 && engAnnualYear(hire, u.date) === curYear;
    }).reduce(function (a, u) { return a + u.days; }, 0));
    out.annual.afterScheduled = engRound1(out.annual.remaining - schedCur);
  }

  // 연차 연도 목록(참고·소멸 표시)
  var maxYear = curYear || 1;
  while (annualUsedAt(today, maxYear + 1) > 0 || (engAnniversary(hire, maxYear + 1) && engAnniversary(hire, maxYear + 1) <= today)) maxYear++;
  var expired = 0;
  for (var y = 1; y <= maxYear; y++) {
    var ys = engAnniversary(hire, y), ye = engAddDays(engAnniversary(hire, y + 1), -1);
    var yg = (ys <= today) ? annualGranted(y) : 0;
    var yu = annualUsedAt(today, y);
    var yr = engRound1(yg - yu);
    var active = (today >= ys && today <= ye);
    if (!active && today > ye && yr > 0) expired += yr;
    out.annual.years.push({ year: y, start: ys, end: ye, granted: yg, used: yu, remaining: yr, active: active, recorded: !!annualFlags[y] });
  }
  if (today < a1) {
    // 1주년 전: 연차는 아직 없음 (미래 연도만 참고로)
    out.annual.years = out.annual.years.filter(function (x) { return x.year === 1; });
  }
  out.expiredDays = engRound1(expired);

  var now = usableAt(today);
  out.usableNow = now.days;
  out.usableBucket = now.bucket;
  out.usableLabel = now.label;
  var after = usableAt(horizon);
  out.usableAfter = after.days;
  out.usableAfterLabel = after.label;
  out.settlementDays = (today >= a1) ? out.monthly.remaining : 0;

  // --- 1~11회차 일정/상태 ---
  var roundsInfo = [];
  engRounds(hire).forEach(function (r) {
    var recorded = false, recordDate = '';
    monthlyGrants.forEach(function (x) { if (x.date === r.due) { recorded = true; recordDate = x.date; } });
    var st = '', missed = 0;
    if (recorded) st = '발생';
    else if (r.due > today) st = '예정';
    else st = '미지급';
    var att = opts.attendance || null;
    if (att && r.start <= today && r.due <= today) {
      var end = r.end < today ? r.end : today;
      var d = r.start;
      var guard = 0;
      while (d && d <= end && guard < 40) {
        guard++;
        if (engIsWeekday(d) && !holi[d]) {
          if (!att[d]) missed++;
        }
        d = engAddDays(d, 1);
      }
      if (!recorded && r.due <= today) st = missed ? '결근 ' + missed + '일' : '미지급(개근)';
    }
    roundsInfo.push({ round: r.round, start: r.start, end: r.end, due: r.due, status: st, recorded: recorded, missed: missed });
  });
  out.monthly.rounds = roundsInfo;

  // --- 다음 발생 예정 ---
  if (today < a1) {
    var next = null;
    roundsInfo.forEach(function (r) { if (!next && r.due > today) next = r; });
    out.nextDue = next ? { kind: '월차', date: next.due, round: next.round } : { kind: '연차', date: a1, round: 0 };
  } else {
    out.nextDue = { kind: '연차', date: engAnniversary(hire, curYear + 1), round: 0 };
  }

  // --- 연차 사용 촉진 (사용기한 만료 D-N 남은 미사용 연차·1주년 전 미사용 월차) ---
  var promoDays = Number(opts.promotionDays) >= 0 && opts.promotionDays !== undefined && opts.promotionDays !== null && String(opts.promotionDays) !== '' ? Number(opts.promotionDays) : 60;
  out.promotion = { level: '', kind: '', days: 0, expiry: '', dday: null, message: '' };
  if (today >= a1) {
    if (out.annual.remaining > 0 && out.annual.expiry) {
      var ddayA = engDaysBetween(today, out.annual.expiry);
      if (ddayA !== null && ddayA >= 0 && ddayA <= promoDays) {
        out.promotion = { level: 'warn', kind: '연차', days: out.annual.remaining, expiry: out.annual.expiry, dday: ddayA,
          message: '연차 사용 촉진: 미사용 연차 ' + out.annual.remaining + '일 · 사용기한 ' + out.annual.expiry + ' (D-' + ddayA + ')' };
      }
    }
  } else if (out.monthly.remaining > 0) {
    var ddayM = engDaysBetween(today, a1);
    if (ddayM !== null && ddayM >= 0 && ddayM <= promoDays) {
      out.promotion = { level: 'warn', kind: '월차', days: out.monthly.remaining, expiry: a1, dday: ddayM,
        message: '1주년 전 미사용 월차 ' + out.monthly.remaining + '일 · ' + a1 + ' 전 사용 또는 정산 필요 (D-' + ddayM + ')' };
    }
  }
  return out;
}

/* ---- 3.0 추가 공통 계산 (attendance.html 과 동일 규칙) ---- */
function engDaysBetween(a, b) {
  var ma = engParseDate(a), mb = engParseDate(b);
  if (ma === null || mb === null) return null;
  return Math.round((mb - ma) / 86400000);
}
/** 근무시간 계산 — 총 근무(gross), 점심 자동 차감(lunch), 실근무(net), 야근(overtime) 분 단위 */
function calcWorkMins(checkIn, checkOut, settings) {
  var out = { gross: 0, lunch: 0, net: 0, overtime: 0 };
  var ci = normHM_(checkIn), co = normHM_(checkOut);
  if (!ci || !co) return out;
  var inM = hmToMin_(ci), outM = hmToMin_(co);
  if (outM <= inM) return out;
  settings = settings || {};
  out.gross = outM - inM;
  var lunchOn = String(settings.lunchEnabled === undefined ? '1' : settings.lunchEnabled) !== '0';
  var minM = Number(settings.lunchMinMinutes); if (!isFinite(minM) || minM < 0) minM = 270;
  var dedM = Number(settings.lunchDeductMinutes); if (!isFinite(dedM) || dedM < 0) dedM = 60;
  out.lunch = (lunchOn && out.gross >= minM) ? Math.min(dedM, out.gross) : 0;
  out.net = Math.max(0, out.gross - out.lunch);
  var otStart = hmToMin_(settings.overtimeStart || '18:01');
  var workEnd = hmToMin_(settings.workEnd || '18:00');
  if (outM >= otStart && outM > workEnd) out.overtime = outM - workEnd;
  return out;
}
function parseIpRules(s) {
  return String(s === undefined || s === null ? '' : s).split(/[,\s]+/).map(function (x) { return x.trim(); }).filter(function (x) { return !!x; });
}
function validIpRule_(x) {
  var s = String(x === undefined || x === null ? '' : x).trim();
  if (!/^(\d{1,3}|\*)(\.(\d{1,3}|\*)){3}$/.test(s)) return false;
  var parts = s.split('.');
  for (var i = 0; i < 4; i++) {
    if (parts[i] === '*') continue;
    var v = Number(parts[i]);
    if (!isFinite(v) || v < 0 || v > 255) return false;
  }
  return true;
}
function ipMatches(ip, rules) {
  ip = String(ip || '').trim();
  if (!ip) return false;
  for (var i = 0; i < (rules || []).length; i++) {
    var rule = String(rules[i] || '').trim();
    if (!rule) continue;
    if (rule === ip) return true;
    if (rule.indexOf('*') >= 0) {
      var rx = new RegExp('^' + rule.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      if (rx.test(ip)) return true;
    }
  }
  return false;
}
function haversineMeters(lat1, lng1, lat2, lng2) {
  var R = 6371000, toRad = Math.PI / 180;
  var dLat = (Number(lat2) - Number(lat1)) * toRad, dLng = (Number(lng2) - Number(lng1)) * toRad;
  var la1 = Number(lat1) * toRad, la2 = Number(lat2) * toRad;
  var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}
function parseCoordNum_(v) {
  if (v === undefined || v === null) return null;
  var s = String(v).trim();
  if (s === '') return null;
  var n = Number(s);
  return isFinite(n) ? n : null;
}
/** 출퇴근 시 IP·위치 판정 (settings 의 allowedIps / geoEnabled / geoLat / geoLng / geoRadius / accessMode) */
function evaluateAccess(settings, ip, loc) {
  settings = settings || {};
  ip = String(ip === undefined || ip === null ? '' : ip).trim();
  var rules = parseIpRules(settings.allowedIps);
  var ipVerdict = '';
  if (rules.length) ipVerdict = !ip ? '미확인' : (ipMatches(ip, rules) ? '사내IP' : '외부IP');
  var officeLat = parseCoordNum_(settings.geoLat), officeLng = parseCoordNum_(settings.geoLng);
  var geoOn = String(settings.geoEnabled || '0') === '1' && officeLat !== null && officeLng !== null;
  var geoVerdict = '', distance = null, lat = null, lng = null;
  if (geoOn) {
    var locLat = loc && typeof loc === 'object' ? parseCoordNum_(loc.lat) : null;
    var locLng = loc && typeof loc === 'object' ? parseCoordNum_(loc.lng) : null;
    if (locLat === null || locLng === null) {
      geoVerdict = '위치미확인';
    } else {
      lat = locLat; lng = locLng;
      var radius = Number(settings.geoRadius); if (!isFinite(radius) || radius <= 0) radius = 150;
      distance = haversineMeters(officeLat, officeLng, lat, lng);
      geoVerdict = distance <= radius ? 'GPS확인' : 'GPS범위밖';
    }
  }
  var ipOutside = (ipVerdict === '외부IP' || ipVerdict === '미확인');
  var geoOutside = (geoVerdict === 'GPS범위밖' || geoVerdict === '위치미확인');
  var outside = ipOutside || geoOutside;
  var blocked = outside && String(settings.accessMode || 'log') === 'block';
  var noteParts = [];
  if (ipVerdict === '외부IP' || ipVerdict === '미확인') noteParts.push('IP ' + ipVerdict);
  if (geoVerdict === 'GPS범위밖') noteParts.push('GPS ' + distance + 'm');
  if (geoVerdict === '위치미확인') noteParts.push('GPS 위치미확인');
  var note = outside ? ('외부/재택(' + noteParts.join(', ') + ')') : '';
  return { ip: ip, ipVerdict: ipVerdict, geoEnabled: geoOn, geoVerdict: geoVerdict, distance: distance, lat: lat, lng: lng, outside: outside, blocked: blocked, note: note };
}
/** 한 직원의 한 달 치 근태 집계 — 출근일수·지각·조퇴·야근·실근무시간·휴가·미체크 */
function summarizeMonth(recs, leaves, emp, settings, month, today) {
  var out = { month: month, attendDays: 0, late: 0, early: 0, overtime: 0, overtimeMinutes: 0,
    grossMinutes: 0, lunchMinutes: 0, netMinutes: 0, leaveDays: 0, leaveByType: {},
    workDays: 0, uncheckedDays: 0, fullLeaveDays: 0, halfLeaveDays: 0, banbanDays: 0, unpaidDays: 0, specialDays: 0 };
  var empId = String((emp && emp.loginId) || '');
  var recMap = {};
  (recs || []).forEach(function (r) { if (r && r.date && r.date.slice(0, 7) === month && r.checkIn && String(r.loginId || empId) === empId) recMap[r.date] = r; });
  var leaveMap = {};
  (leaves || []).forEach(function (l) {
    if (!l || !l.date || l.date.slice(0, 7) !== month) return;
    if (String(l.loginId || empId) !== empId) return;
    if (String(l.status || '승인') !== '승인') return;
    var d = engTypeDays(l.type, l.days);
    out.leaveDays = engRound1(out.leaveDays + d);
    out.leaveByType[l.type] = engRound1((out.leaveByType[l.type] || 0) + d);
    if (isFullDayLeave_(l.type)) { leaveMap[l.date] = true; out.fullLeaveDays = engRound1(out.fullLeaveDays + d); }
    else if (l.type === '반반차') out.banbanDays = engRound1(out.banbanDays + d);
    else if (l.type === '무급') out.unpaidDays = engRound1(out.unpaidDays + d);
    else if (l.type === '특별휴가') out.specialDays = engRound1(out.specialDays + d);
    else out.halfLeaveDays = engRound1(out.halfLeaveDays + d);
  });
  var holi = {};
  String((settings || {}).holidays || '').split(/[,\s]+/).forEach(function (x) { if (x) holi[x] = true; });
  var hire = emp && emp.hireDate ? emp.hireDate : '';
  monthDates_(month).forEach(function (d) {
    if (hire && d.date < hire) return;
    if (d.date > today) return;
    var isOff = (d.dow === 0 || d.dow === 6) || !!holi[d.date];
    var r = recMap[d.date];
    if (!isOff) out.workDays++;
    else if (!r) return; // 주말·휴무일은 출근 기록이 있는 날만 집계
    if (r) {
      out.attendDays++;
      if (r.checkInStatus === '지각') out.late++;
      if (r.checkOutStatus === '조퇴') out.early++;
      if (r.checkOutStatus === '야근') out.overtime++;
      var w = calcWorkMins(r.checkIn, r.checkOut, settings);
      out.grossMinutes += w.gross; out.lunchMinutes += w.lunch; out.netMinutes += w.net; out.overtimeMinutes += w.overtime;
    } else if (!leaveMap[d.date]) {
      out.uncheckedDays++;
    }
  });
  out.grossMinutes = Math.round(out.grossMinutes); out.lunchMinutes = Math.round(out.lunchMinutes);
  out.netMinutes = Math.round(out.netMinutes); out.overtimeMinutes = Math.round(out.overtimeMinutes);
  return out;
}
/** 한 직원의 월별 출근부 (평일 날짜별 행 — 주말·휴무일은 기록이 있는 날만 포함) */
function buildLedgerDays(emp, month, records, leaves, settings, today) {
  var empId = String((emp && emp.loginId) || '');
  var recMap = {};
  (records || []).forEach(function (r) { if (r && r.loginId === empId && r.date && r.date.slice(0, 7) === month) recMap[r.date] = r; });
  var lvMap = {};
  (leaves || []).forEach(function (l) {
    if (!l || l.loginId !== empId || !l.date || l.date.slice(0, 7) !== month) return;
    if (String(l.status || '승인') !== '승인') return;
    if (!lvMap[l.date]) lvMap[l.date] = [];
    lvMap[l.date].push(l);
  });
  var holi = {};
  String((settings || {}).holidays || '').split(/[,\s]+/).forEach(function (x) { if (x) holi[x] = true; });
  var hire = emp && emp.hireDate ? emp.hireDate : '';
  var out = [];
  monthDates_(month).forEach(function (d) {
    if (hire && d.date < hire) return;
    var r = recMap[d.date] || null;
    var lvs = lvMap[d.date] || [];
    var isOff = (d.dow === 0 || d.dow === 6) || !!holi[d.date];
    if (isOff && !r && !lvs.length) return; // 주말·휴무일은 기록이 있는 날만 표시
    var lvTypes = lvs.map(function (l) { return l.type; }).join('·');
    var lvDays = 0; lvs.forEach(function (l) { lvDays = engRound1(lvDays + engTypeDays(l.type, l.days)); });
    var fullLeave = false; lvs.forEach(function (l) { if (isFullDayLeave_(l.type)) fullLeave = true; });
    var w = r ? calcWorkMins(r.checkIn, r.checkOut, settings) : { gross: 0, lunch: 0, net: 0, overtime: 0 };
    var future = d.date > today;
    var status = '';
    if (future) status = '예정';
    else if (r && r.checkOut) status = '퇴근완료';
    else if (r && r.checkIn) status = '근무중';
    else if (lvTypes) status = lvTypes;
    else if (holi[d.date]) status = '휴무';
    else status = '미체크';
    out.push({
      date: d.date, dow: d.dow, future: future, holiday: !!holi[d.date],
      checkIn: r ? r.checkIn : '', checkInStatus: r ? r.checkInStatus : '', checkInReason: r ? r.checkInReason : '',
      checkOut: r ? r.checkOut : '', checkOutStatus: r ? r.checkOutStatus : '', checkOutReason: r ? r.checkOutReason : '',
      workMinutes: w.gross, grossMinutes: w.gross, lunchMinutes: w.lunch, netMinutes: w.net, overtimeMinutes: w.overtime,
      leaveType: lvTypes, leaveDays: lvDays, leaveReason: lvs.map(function (l) { return l.reason; }).filter(function (x) { return !!x; }).join(' / '),
      status: status, ipVerdict: r ? (r.ipVerdict || '') : '', geoVerdict: r ? (r.geoVerdict || '') : '', note: r ? (r.note || '') : ''
    });
  });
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
    ip: str(row['IP주소']),
    ipVerdict: str(row['IP판정']),
    coord: str(row['위치좌표']),
    geoVerdict: str(row['위치판정']),
    note: str(row['비고']),
    createdAt: cellStamp_(row['등록시각']),
    updatedAt: cellStamp_(row['수정시각']),
    _row: row._row || 0
  };
}

function rowToCorrection_(row) {
  return {
    id: str(row['요청ID']),
    createdAt: cellStamp_(row['신청시각']),
    loginId: str(row['사번']),
    name: str(row['이름']),
    date: cellDate_(row['대상날짜']),
    prevCheckIn: cellTime_(row['기존출근']),
    prevCheckOut: cellTime_(row['기존퇴근']),
    newCheckIn: cellTime_(row['요청출근']),
    newCheckOut: cellTime_(row['요청퇴근']),
    reason: str(row['사유']),
    status: str(row['상태']) || '대기',
    by: str(row['처리자']),
    decidedAt: cellStamp_(row['처리시각']),
    rejectReason: str(row['반려사유']),
    _row: row._row || 0
  };
}

function rowToNotice_(row) {
  return {
    id: str(row['공지ID']),
    createdAt: cellStamp_(row['작성시각']),
    by: str(row['작성자']),
    title: str(row['제목']),
    content: str(row['내용']),
    important: str(row['중요']) === 'Y' ? 'Y' : 'N',
    status: str(row['상태']) || '게시',
    updatedAt: cellStamp_(row['수정시각']),
    _row: row._row || 0
  };
}

function rowToLeave_(row) {
  var days = toNum(row['일수']);
  if (!days) days = engTypeDays(str(row['종류']), 0);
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
  if (leaveType === '반반차') {
    // 반반차 = 2시간 단축 근무: 퇴근 기준을 workEnd - 2시간으로 완화
    var bb = hmToMin_(settings.workEnd) - 120;
    if (bb < 0) bb = 0;
    var bbHM = pad2(Math.floor(bb / 60)) + ':' + pad2(bb % 60);
    if (t < bbHM) return '조퇴';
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
// 5-1. 휴가 현황 계산 · 잔여 동기화 (연차 규칙 엔진 연동)
// ============================================================================

/** 하루 종일 휴가(출근 처리 없이 휴가로 기록)인 종류 */
function isFullDayLeave_(type) { return type === '월차' || type === '연차' || type === '무급' || type === '특별휴가'; }

function engOptsFor_(settings, extra) {
  var holi = {};
  str(settings.holidays).split(/[,\s]+/).forEach(function (d) { if (d) holi[d] = true; });
  var o = {
    annualDays: Number(settings.annualGrantDays) > 0 ? Number(settings.annualGrantDays) : ENG_DEFAULT_ANNUAL,
    promotionDays: settings.promotionDays === undefined || settings.promotionDays === '' ? 60 : Number(settings.promotionDays),
    holidays: holi
  };
  if (extra) Object.keys(extra).forEach(function (k) { o[k] = extra[k]; });
  return o;
}

/** 한 번에 읽어 여러 직원을 계산할 때 쓰는 묶음 (출석 = 출근기록 또는 승인 휴가) */
function leaveCtx_() {
  var settings = getSettings_();
  var leaves = readTable_(SHEETS.LEAVE).rows.map(rowToLeave_);
  var ledger = readTable_(SHEETS.LEDGER).rows.map(rowToLedger_);
  var att = {};
  attRowsToMap_(att, readTable_(SHEETS.ATT).rows.map(rowToRecord_));
  leaves.forEach(function (l) {
    if (l.status !== '승인' || !l.date) return;
    if (!att[l.loginId]) att[l.loginId] = {};
    att[l.loginId][l.date] = true;
  });
  return { settings: settings, leaves: leaves, ledger: ledger, att: att, today: dateStr_(new Date()) };
}
function attRowsToMap_(into, recs) {
  recs.forEach(function (r) {
    if (!r.checkIn || !r.date) return;
    if (!into[r.loginId]) into[r.loginId] = {};
    into[r.loginId][r.date] = true;
  });
  return into;
}
function summaryFor_(emp, ctx) {
  return engSummary(emp, ctx.leaves, ctx.ledger, engOptsFor_(ctx.settings, {
    today: ctx.today, attendance: ctx.att[emp.loginId] || {}
  }));
}
/** 잔여월차(캐시)를 오늘 기준 '현재 잔여'로 다시 계산해 시트에 반영 */
function refreshBalances_(ctx) {
  ctx = ctx || leaveCtx_();
  var tEmp = readTable_(SHEETS.EMP);
  var changed = [];
  tEmp.rows.forEach(function (row) {
    var emp = rowToEmp_(row);
    var s = summaryFor_(emp, ctx);
    if (s.error) return;
    var cur = round1(toNum(row['잔여월차']));
    if (cur !== s.usableNow) {
      row['잔여월차'] = s.usableNow;
      updateRow_(tEmp.sheet, row['_row'], row);
      changed.push(emp.loginId);
    }
  });
  return changed;
}
/** 특정 사용일 기준으로 그 휴가가 차감될 곳의 잔여 (1주년 전 → 월차 / 이후 → 연차) */
function availableForDate_(emp, ctx, date) {
  var s = engSummary(emp, ctx.leaves, ctx.ledger, engOptsFor_(ctx.settings, { today: date }));
  return { days: s.usableNow, bucket: s.usableBucket, label: s.usableLabel };
}
/** 회차 기간 중 출근·승인휴가가 없는 평일(결근) 목록 */
function missedWeekdays_(loginId, start, end, ctx, holi, today) {
  var att = ctx.att[loginId] || {};
  var out = [];
  var d = start, last = end < today ? end : today, guard = 0;
  while (d && d <= last && guard < 45) {
    guard++;
    if (engIsWeekday(d) && !holi[d] && !att[d]) out.push(d);
    d = engAddDays(d, 1);
  }
  return out;
}

/** 1주년정산 시트가 없으면 만들어 준다 (기존 시트를 쓰던 경우 대비) */
function ensureAnnivSheet_() {
  try {
    return getSheet_(SHEETS.ANNIV);
  } catch (e) {
    var sh = getSS_().insertSheet(SHEETS.ANNIV);
    sh.getRange(1, 1, 1, HEADERS.ANNIV.length).setValues([HEADERS.ANNIV]);
    sh.setFrozenRows(1);
    return sh;
  }
}
/** 1주년 정산 관리 표 (계산값 + 저장된 상태) */
function anniversaryRows_(ctx) {
  ctx = ctx || leaveCtx_();
  var stored = {};
  ensureAnnivSheet_();
  try {
    readTable_(SHEETS.ANNIV).rows.forEach(function (r) {
      stored[str(r['사번'])] = { status: str(r['정산상태']), note: str(r['비고']), at: str(r['수정시각']), by: str(r['수정자']) };
    });
  } catch (e) { /* 시트가 아직 없으면 무시 */ }
  var emps = readTable_(SHEETS.EMP).rows.map(rowToEmp_)
    .filter(function (e) { return e.role !== 'admin' && e.status !== '비활성' && e.status !== '퇴사' && isValidDate_(e.hireDate); });
  return emps.map(function (emp) {
    var s = summaryFor_(emp, ctx);
    var usedBefore = round1(s.monthly.used + s.monthly.scheduled);
    // 최대 발생 11회 × 회차 지급일수 기준으로 정산 대상 계산
    var cap = ENG_MAX_MONTHLY * (Number(ctx.settings.monthlyGrantDays) > 0 ? Number(ctx.settings.monthlyGrantDays) : 1);
    var target = round1(Math.max(0, cap - usedBefore));
    var st = stored[emp.loginId] || {};
    var status = st.status || (emp.hireDate && engAnniversary(emp.hireDate, 1) > ctx.today ? '1주년 이후 확인' : (target > 0 ? '확인 필요' : '없음'));
    if (ANNIV_STATUSES.indexOf(status) < 0) status = '확인 필요';
    return {
      loginId: emp.loginId, name: emp.name, dept: emp.dept, hireDate: emp.hireDate,
      anniversary: s.firstAnniv, cap: cap, granted: s.monthly.granted,
      usedBefore: usedBefore, target: target, status: status, statusNote: st.note || '',
      expiry: engAddDays(engAnniversary(emp.hireDate, 2), -1),
      settlementDone: status === '정산 완료', updatedAt: st.at || '', updatedBy: st.by || ''
    };
  });
}
/** 승인 휴가에 실제 사용/예정 구분을 붙임 */
function withPhase_(l, today) {
  var status = l.status;
  var phase = '';
  if (status === '승인') phase = (l.date && l.date > today) ? '예정' : '실제 사용';
  return {
    id: l.id, createdAt: l.createdAt, loginId: l.loginId, name: l.name, type: l.type, days: l.days,
    date: l.date, reason: l.reason, status: status, phase: phase, by: l.by, decidedAt: l.decidedAt, rejectReason: l.rejectReason
  };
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

  var allLedger = readTable_(SHEETS.LEDGER).rows.map(rowToLedger_);
  var ledger = allLedger.filter(function (x) { return x.loginId === emp.loginId; })
    .sort(function (a, b) { return (b.createdAt || '').localeCompare(a.createdAt || ''); })
    .slice(0, 20);

  // 휴가 현황(1년 미만 월차 / 15일 연차 분리)
  var attMap = attRowsToMap_({}, myRecs);
  myLeaves.forEach(function (l) { if (l.status === '승인' && l.date) attMap[l.date] = true; });
  var summary = engSummary(emp, allLeaves, allLedger, engOptsFor_(settings, { today: today, attendance: attMap }));

  // 3.0: 이번 달 근태 요약, 내 수정 요청, 게시 중 공지사항
  var monthSummary = summarizeMonth(myRecs, myLeaves, emp, settings, month, today);
  var myCorrections = readTable_(SHEETS.CORR).rows.map(rowToCorrection_)
    .filter(function (c) { return c.loginId === emp.loginId; })
    .sort(function (a, b) { return (b.createdAt || '').localeCompare(a.createdAt || ''); })
    .slice(0, 20)
    .map(function (c) { return publicCorrection_(c); });

  return {
    me: (function () { var p = publicEmp_(emp); p.leaveBalance = summary.usableNow; return p; })(),
    settings: settings,
    serverTime: Date.now(),
    today: { date: today, record: todayRecord, leave: todayLeave ? withPhase_(todayLeave, today) : null },
    monthRecords: monthRecords,
    leaves: myLeaves.map(function (l) { return withPhase_(l, today); }),
    ledger: ledger,
    correctionRequests: myCorrections,
    notices: activeNotices_(),
    monthSummary: monthSummary,
    leaveSummary: summary
  };
}

function publicCorrection_(c) {
  return { id: c.id, createdAt: c.createdAt, loginId: c.loginId, name: c.name, date: c.date,
    prevCheckIn: c.prevCheckIn, prevCheckOut: c.prevCheckOut, newCheckIn: c.newCheckIn, newCheckOut: c.newCheckOut,
    reason: c.reason, status: c.status, by: c.by, decidedAt: c.decidedAt, rejectReason: c.rejectReason };
}
function activeNotices_() {
  var rows = [];
  try { rows = readTable_(SHEETS.NOTICE).rows.map(rowToNotice_); } catch (e) { rows = []; }
  return rows.filter(function (n) { return n && n.status === '게시'; })
    .sort(function (a, b) {
      var ia = a.important === 'Y' ? 1 : 0, ib = b.important === 'Y' ? 1 : 0;
      if (ia !== ib) return ib - ia;
      return (b.createdAt || '').localeCompare(a.createdAt || '');
    }).slice(0, 10);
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
    if (leave && isFullDayLeave_(leave.type)) {
      throw apiError_('오늘은 ' + leave.type + ' 승인일입니다. 출근 처리 없이 휴가로 기록됩니다.', 'ON_LEAVE');
    }
    var accIn = evaluateAccess(settings, req.ip, req.location);
    if (accIn.blocked) {
      throw apiError_('사내 IP/위치에서만 출퇴근할 수 있습니다. (' + (accIn.ipVerdict || 'IP 미확인') + (accIn.geoVerdict ? ' · ' + accIn.geoVerdict + (accIn.distance != null ? ' ' + accIn.distance + 'm' : '') : '') + ')', 'OUTSIDE_ACCESS');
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
      '수정시각': stamp,
      'IP주소': accIn.ip,
      'IP판정': accIn.ipVerdict,
      '위치좌표': accIn.lat != null ? (accIn.lat.toFixed(6) + ',' + accIn.lng.toFixed(6)) : '',
      '위치판정': accIn.geoVerdict + (accIn.distance != null ? ' · ' + accIn.distance + 'm' : ''),
      '비고': accIn.note
    };
    appendRow_(tAtt.sheet, rec);
    return {
      notice: { kind: status === '지각' ? 'warn' : 'ok', text: '출근 처리 완료 · ' + hm + ' ' + status + (status === '지각' ? ' (사유 기록됨)' : '') + (accIn.note ? ' · ' + accIn.note : '') },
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
    if (leave && isFullDayLeave_(leave.type)) throw apiError_('오늘은 ' + leave.type + ' 승인일입니다.', 'ON_LEAVE');
    var leaveType = leave ? leave.type : '';

    var accOut = evaluateAccess(settings, req.ip, req.location);
    if (accOut.blocked) {
      throw apiError_('사내 IP/위치에서만 출퇴근할 수 있습니다. (' + (accOut.ipVerdict || 'IP 미확인') + (accOut.geoVerdict ? ' · ' + accOut.geoVerdict + (accOut.distance != null ? ' ' + accOut.distance + 'm' : '') : '') + ')', 'OUTSIDE_ACCESS');
    }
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
    row['IP주소'] = accOut.ip;
    row['IP판정'] = accOut.ipVerdict;
    row['위치좌표'] = accOut.lat != null ? (accOut.lat.toFixed(6) + ',' + accOut.lng.toFixed(6)) : '';
    row['위치판정'] = accOut.geoVerdict + (accOut.distance != null ? ' · ' + accOut.distance + 'm' : '');
    if (accOut.note) {
      var prevNote = str(row['비고']);
      row['비고'] = prevNote ? (prevNote + ' / ' + accOut.note) : accOut.note;
    }
    row['수정시각'] = stampStr_(now);
    updateRow_(tAtt.sheet, row['_row'], row);
    return {
      notice: { kind: (status === '조퇴' || status === '야근') ? 'warn' : 'ok', text: '퇴근 처리 완료 · ' + hm + ' ' + status + (status !== '정상' ? ' (사유 기록됨)' : '') + (accOut.note ? ' · ' + accOut.note : '') },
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
    var days = engTypeDays(type, 0);
    if (days <= 0 && type !== '무급' && type !== '특별휴가') throw apiError_('휴가 종류가 올바르지 않습니다.', 'BAD_REQUEST');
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
    // 잔여 확인 (사용일 기준으로 차감될 곳 — 1주년 전이면 1년 미만 월차, 1주년 이후면 15일 연차)
    var fresh = currentEmp_(emp.loginId);
    if (!fresh) throw apiError_('계정을 찾을 수 없습니다.', 'UNAUTHORIZED');
    var ctx = leaveCtx_();
    var av = availableForDate_(fresh, ctx, date);
    if (days > 0 && av.days < days) {
      throw apiError_(av.label + ' 잔여가 부족합니다. (잔여 ' + av.days + '일 / 필요 ' + days + '일)', 'INSUFFICIENT_BALANCE');
    }

    var stamp = stampStr_(now);
    var id = 'L' + Utilities.formatDate(now, TZ, 'yyyyMMddHHmmss') + Math.floor(Math.random() * 900 + 100);
    appendRow_(getSheet_(SHEETS.LEAVE), {
      '신청ID': id, '신청시각': stamp, '사번': fresh.loginId, '이름': fresh.name,
      '종류': type, '일수': days, '사용일': date, '사유': reason,
      '상태': '대기', '처리자': '', '처리시각': '', '반려사유': ''
    });
    var noticeText = (days > 0)
      ? (type + ' 신청을 접수했습니다. 승인되면 ' + av.label + '에서 ' + days + '일 차감됩니다.')
      : (type + ' 신청을 접수했습니다. 승인되어도 잔여 일수는 차감되지 않습니다.');
    return {
      notice: { kind: 'ok', text: noticeText },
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

// ============================================================================
// 6-1. 3.0 직원 API — 내 월별 출근부 · 출퇴근 수정 요청
// ============================================================================

function doMyMonthly_(emp, req) {
  var now = new Date();
  var today = dateStr_(now);
  var month = str(req.month) && isValidMonth_(str(req.month)) ? str(req.month) : monthStr_(now);
  var settings = getSettings_();
  var att = readTable_(SHEETS.ATT).rows.map(rowToRecord_).filter(function (r) { return r.date.slice(0, 7) === month; });
  var allLeaves = readTable_(SHEETS.LEAVE).rows.map(rowToLeave_);
  var leaves = allLeaves.filter(function (l) { return l.date.slice(0, 7) === month && l.status === '승인'; });
  var summary = summarizeMonth(att, leaves, emp, settings, month, today);
  var days = buildLedgerDays(emp, month, att, leaves, settings, today);
  var ctx = leaveCtx_();
  var leaveSummary = summaryFor_(emp, ctx);
  return { month: month, me: publicEmp_(emp), settings: settings, today: today, summary: summary, leaveSummary: leaveSummary, days: days };
}

function doRequestCorrection_(emp, req) {
  return withLock_(function () {
    var now = new Date();
    var today = dateStr_(now);
    var date = cellDate_(req.date);
    if (!isValidDate_(date)) throw apiError_('날짜를 올바르게 입력해 주세요.', 'BAD_REQUEST');
    if (date > today) throw apiError_('미래 날짜는 수정 요청할 수 없습니다.', 'BAD_REQUEST');
    if (emp.hireDate && date < emp.hireDate) throw apiError_('입사일 이전 날짜는 수정 요청할 수 없습니다.', 'BAD_REQUEST');
    var rawIn = req.checkIn === undefined || req.checkIn === null ? '' : String(req.checkIn).trim();
    var rawOut = req.checkOut === undefined || req.checkOut === null ? '' : String(req.checkOut).trim();
    var ci = rawIn ? normHM_(rawIn) : '';
    var co = rawOut ? normHM_(rawOut) : '';
    if ((rawIn && !ci) || (rawOut && !co)) throw apiError_('시각 형식이 올바르지 않습니다. (HH:MM)', 'BAD_REQUEST');
    if (!ci && !co) throw apiError_('수정할 출근시각 또는 퇴근시각을 하나 이상 입력해 주세요.', 'BAD_REQUEST');
    if (ci && co && hmToMin_(co) <= hmToMin_(ci)) throw apiError_('퇴근 시각은 출근 시각보다 늦어야 합니다.', 'BAD_REQUEST');
    var reason = str(req.reason);
    if (!reason) throw apiError_('수정 사유를 입력해 주세요.', 'BAD_REQUEST');
    if (reason.length > 200) throw apiError_('사유는 200자 이내로 입력해 주세요.', 'BAD_REQUEST');

    var tCorr = readTable_(SHEETS.CORR);
    var dup = false;
    tCorr.rows.map(rowToCorrection_).forEach(function (c) {
      if (c.loginId === emp.loginId && c.date === date && c.status === '대기') dup = true;
    });
    if (dup) throw apiError_('해당 날짜에 이미 승인 대기 중인 수정 요청이 있습니다.', 'DUPLICATE');

    var prev = null;
    readTable_(SHEETS.ATT).rows.map(rowToRecord_).forEach(function (r) { if (r.loginId === emp.loginId && r.date === date) prev = r; });
    var prevIn = prev ? prev.checkIn : '', prevOut = prev ? prev.checkOut : '';
    var stamp = stampStr_(now);
    var id = 'C' + Utilities.formatDate(now, TZ, 'yyyyMMddHHmmss') + Math.floor(Math.random() * 900 + 100);
    appendRow_(tCorr.sheet, {
      '요청ID': id, '신청시각': stamp, '사번': emp.loginId, '이름': emp.name, '대상날짜': date,
      '기존출근': prevIn, '기존퇴근': prevOut,
      '요청출근': ci || prevIn, '요청퇴근': co || prevOut,
      '사유': reason, '상태': '대기', '처리자': '', '처리시각': '', '반려사유': ''
    });
    return { notice: { kind: 'ok', text: date + ' 출퇴근 수정 요청을 접수했습니다. 관리자 승인 후 반영됩니다.' }, state: buildStateFresh_(emp) };
  });
}

function doCancelCorrection_(emp, req) {
  return withLock_(function () {
    var id = str(req.id);
    var t = readTable_(SHEETS.CORR);
    var row = null;
    for (var i = 0; i < t.rows.length; i++) {
      if (str(t.rows[i]['요청ID']) === id) { row = t.rows[i]; break; }
    }
    if (!row) throw apiError_('수정 요청 내역을 찾을 수 없습니다.', 'NOT_FOUND');
    if (str(row['사번']) !== emp.loginId) throw apiError_('본인 요청만 취소할 수 있습니다.', 'FORBIDDEN');
    if (str(row['상태']) !== '대기') throw apiError_('대기 상태인 요청만 취소할 수 있습니다.', 'BAD_REQUEST');
    row['상태'] = '취소';
    row['처리자'] = emp.name + '(신청자)';
    row['처리시각'] = stampStr_(new Date());
    updateRow_(t.sheet, row['_row'], row);
    return { notice: { kind: 'ok', text: '수정 요청을 취소했습니다.' }, state: buildStateFresh_(emp) };
  });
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
  var ctx = leaveCtx_();

  var list = emps.map(function (emp) {
    var rec = null, leave = null;
    att.forEach(function (r) { if (r.loginId === emp.loginId) rec = r; });
    leaves.forEach(function (l) { if (l.loginId === emp.loginId) leave = l; });
    var leaveType = leave ? leave.type : '';
    var state = '미출근';
    if (isFullDayLeave_(leaveType)) state = leaveType;
    else if (rec && rec.checkIn) state = rec.checkOut ? '퇴근완료' : '근무중';
    else if (leaveType) state = leaveType;
    var tags = [];
    if (rec) {
      if (rec.checkInStatus === '지각') tags.push('지각');
      if (rec.checkOutStatus === '조퇴') tags.push('조퇴');
      if (rec.checkOutStatus === '야근') tags.push('야근');
    }
    return {
      loginId: emp.loginId, name: emp.name, dept: emp.dept, role: emp.role, status: emp.status,
      leaveBalance: summaryFor_(emp, ctx).usableNow, date: date, state: state,
      leaveType: leaveType, leaveReason: leave ? leave.reason : '', leaveDays: leave ? leave.days : 0,
      checkIn: rec ? rec.checkIn : '', checkInStatus: rec ? rec.checkInStatus : '', checkInReason: rec ? rec.checkInReason : '',
      checkOut: rec ? rec.checkOut : '', checkOutStatus: rec ? rec.checkOutStatus : '', checkOutReason: rec ? rec.checkOutReason : '',
      workMinutes: rec ? rec.workMinutes : 0, tags: tags,
      ipVerdict: rec ? (rec.ipVerdict || '') : '', geoVerdict: rec ? (rec.geoVerdict || '') : '', note: rec ? (rec.note || '') : ''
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

  var pendingLeave = readTable_(SHEETS.LEAVE).rows.map(rowToLeave_).filter(function (l) { return l.status === '대기'; }).length;
  var pendingCorr = 0;
  try { pendingCorr = readTable_(SHEETS.CORR).rows.map(rowToCorrection_).filter(function (c) { return c.status === '대기'; }).length; } catch (e) { pendingCorr = 0; }
  var approvals = { leave: pendingLeave, correction: pendingCorr, total: pendingLeave + pendingCorr };

  var promoList = [];
  emps.forEach(function (emp) {
    if (emp.role === 'admin') return;
    var s = summaryFor_(emp, ctx);
    if (s.promotion && s.promotion.level === 'warn') {
      promoList.push({ loginId: emp.loginId, name: emp.name, kind: s.promotion.kind, days: s.promotion.days, expiry: s.promotion.expiry, dday: s.promotion.dday, message: s.promotion.message });
    }
  });

  return { date: date, settings: settings, employees: list, summary: summary, approvals: approvals, promotionList: promoList, promotionCount: promoList.length };
}

function adminMonthly_(req) {
  var now = new Date();
  var today = dateStr_(now);
  var month = str(req.month) && isValidMonth_(str(req.month)) ? str(req.month) : monthStr_(now);
  var filterId = str(req.loginId);
  var settings = getSettings_();

  var emps = readTable_(SHEETS.EMP).rows.map(rowToEmp_);
  var attAll = readTable_(SHEETS.ATT).rows.map(rowToRecord_);
  var att = attAll.filter(function (r) { return r.date.slice(0, 7) === month; });
  var leavesAll = readTable_(SHEETS.LEAVE).rows.map(rowToLeave_);
  var leaves = leavesAll.filter(function (l) { return l.date.slice(0, 7) === month && l.status === '승인'; });

  var dataIds = {};
  att.forEach(function (r) { dataIds[r.loginId] = true; });
  leaves.forEach(function (l) { dataIds[l.loginId] = true; });
  var empOptions = emps.filter(function (e) { return dataIds[e.loginId] || (e.status !== '비활성' && e.status !== '퇴사'); })
    .map(function (e) { return { loginId: e.loginId, name: e.name, dept: e.dept }; });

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
        workMinutes: 0, grossMinutes: 0, lunchMinutes: 0, netMinutes: 0, overtimeMinutes: 0,
        leaveType: '', leaveDays: 0, leaveReason: '',
        ipVerdict: '', geoVerdict: '', coord: '', note: ''
      };
    }
    return map[k];
  }
  att.forEach(function (r) {
    var row = ensureRow(r.date, r.loginId);
    row.name = r.name || row.name;
    row.checkIn = r.checkIn; row.checkInStatus = r.checkInStatus; row.checkInReason = r.checkInReason;
    row.checkOut = r.checkOut; row.checkOutStatus = r.checkOutStatus; row.checkOutReason = r.checkOutReason;
    var w = calcWorkMins(r.checkIn, r.checkOut, settings);
    row.workMinutes = w.gross; row.grossMinutes = w.gross; row.lunchMinutes = w.lunch; row.netMinutes = w.net; row.overtimeMinutes = w.overtime;
    row.ipVerdict = r.ipVerdict || ''; row.geoVerdict = r.geoVerdict || ''; row.coord = r.coord || ''; row.note = r.note || '';
  });
  leaves.forEach(function (l) {
    var row = ensureRow(l.date, l.loginId);
    row.name = l.name || row.name;
    row.leaveDays = round1(row.leaveDays + l.days);
    row.leaveType = row.leaveType ? row.leaveType + '·' + l.type : l.type;
    row.leaveReason = row.leaveReason ? row.leaveReason + ' / ' + l.reason : l.reason;
  });

  var rows = Object.keys(map).map(function (k) { return map[k]; });
  if (filterId) rows = rows.filter(function (r) { return r.loginId === filterId; });
  rows.sort(function (a, b) { return a.date !== b.date ? (a.date < b.date ? -1 : 1) : (a.loginId < b.loginId ? -1 : a.loginId > b.loginId ? 1 : 0); });

  var summary = [];
  var lctx = leaveCtx_();
  empOptions.forEach(function (e) {
    if (filterId && e.loginId !== filterId) return;
    var emp = null;
    emps.forEach(function (x) { if (x.loginId === e.loginId) emp = x; });
    if (!emp) return;
    var ms = summarizeMonth(att, leaves, emp, settings, month, today);
    var sum = summaryFor_(emp, lctx);
    var s = {
      loginId: e.loginId, name: e.name, dept: e.dept, status: emp.status || '',
      leaveBalance: sum.usableNow, usableAfter: sum.usableAfter,
      attendDays: ms.attendDays, late: ms.late, early: ms.early, overtime: ms.overtime, overtimeMinutes: ms.overtimeMinutes,
      grossMinutes: ms.grossMinutes, lunchMinutes: ms.lunchMinutes, netMinutes: ms.netMinutes,
      leaveDays: ms.leaveDays, leaveByType: ms.leaveByType, workDays: ms.workDays, uncheckedDays: ms.uncheckedDays,
      fullLeaveDays: ms.fullLeaveDays, halfLeaveDays: ms.halfLeaveDays, banbanDays: ms.banbanDays,
      unpaidDays: ms.unpaidDays, specialDays: ms.specialDays,
      promotion: sum.promotion || null
    };
    if (s.attendDays || s.fullLeaveDays || s.halfLeaveDays || s.banbanDays || s.unpaidDays || s.specialDays || (emp.status !== '비활성' && emp.status !== '퇴사')) summary.push(s);
  });

  var days = [];
  if (filterId) {
    var fe = null;
    emps.forEach(function (x) { if (x.loginId === filterId) fe = x; });
    if (fe) days = buildLedgerDays(fe, month, att, leaves, settings, today);
  }

  return { month: month, filterId: filterId, employees: empOptions, rows: rows, summary: summary, days: days, today: today, settings: settings };
}

function adminLeaves_(req) {
  var ctx = leaveCtx_();
  var today = ctx.today;
  var all = ctx.leaves;
  var pending = all.filter(function (l) { return l.status === '대기'; })
    .sort(function (a, b) { return (a.createdAt || '').localeCompare(b.createdAt || ''); });
  var history = all.filter(function (l) { return l.status !== '대기'; })
    .sort(function (a, b) { return (b.decidedAt || b.createdAt || '').localeCompare(a.decidedAt || a.createdAt || ''); })
    .slice(0, 100);
  var emps = readTable_(SHEETS.EMP).rows.map(rowToEmp_);
  var active = emps.filter(function (e) { return e.status !== '비활성' && e.status !== '퇴사'; });
  var balances = active.map(function (e) {
    var s = summaryFor_(e, ctx);
    return {
      loginId: e.loginId, name: e.name, dept: e.dept, role: e.role, leaveBalance: s.usableNow, status: e.status,
      hireDate: e.hireDate, firstAnniv: s.firstAnniv, usableBucket: s.usableBucket, usableLabel: s.usableLabel,
      monthly: s.monthly, annual: s.annual, settlementDays: s.settlementDays,
      usableNow: s.usableNow, usableAfter: s.usableAfter, scheduledTotal: s.scheduledTotal,
      nextDue: s.nextDue, expiredDays: s.expiredDays, promotion: s.promotion || null, error: s.error
    };
  });
  var ledger = ctx.ledger
    .sort(function (a, b) { return (b.createdAt || '').localeCompare(a.createdAt || ''); })
    .slice(0, 100);
  return {
    pending: pending.map(function (l) { return withPhase_(l, today); }),
    history: history.map(function (l) { return withPhase_(l, today); }),
    balances: balances,
    anniversaries: anniversaryRows_(ctx),
    plans: active.filter(function (e) { return e.role !== 'admin' && !summaryFor_(e, ctx).error; }).map(function (e) {
      var s = summaryFor_(e, ctx);
      return { loginId: e.loginId, name: e.name, hireDate: e.hireDate, firstAnniv: s.firstAnniv, rounds: s.monthly.rounds };
    }),
    ledger: ledger,
    settings: ctx.settings,
    today: today,
    annivStatuses: ANNIV_STATUSES,
    prevMonth: prevMonth_(monthStr_(new Date())),
    currentMonth: monthStr_(new Date())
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
    var days = toNum(lrow['일수']) || engTypeDays(type, 0);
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

    // 승인: 사용일 기준 bucket 잔여 확인 → 이력 기록 → 잔여 재계산
    var tEmp = readTable_(SHEETS.EMP);
    var erow = findEmpRow_(tEmp, empId);
    if (!erow) throw apiError_('직원 계정을 찾을 수 없습니다: ' + empId, 'NOT_FOUND');
    var ctx0 = leaveCtx_();
    var empObj = rowToEmp_(erow);
    var av = availableForDate_(empObj, ctx0, useDate);
    if (days > 0 && av.days < days) {
      throw apiError_(empName + '님의 ' + av.label + ' 잔여가 부족합니다. (잔여 ' + av.days + '일 / 필요 ' + days + '일) — [관리자 조정]으로 먼저 맞춰 주세요.', 'INSUFFICIENT_BALANCE');
    }

    lrow['상태'] = '승인';
    lrow['처리자'] = actor.name;
    lrow['처리시각'] = stamp;
    updateRow_(tLeave.sheet, lrow['_row'], lrow);

    if (days > 0) {
      appendRow_(getSheet_(SHEETS.LEDGER), {
        '이력ID': 'U-' + leaveId,
        '일자': stamp.slice(0, 10),
        '사번': empId, '이름': empName,
        '구분': '휴가사용', '변동일수': -days,
        '적용월/사용일': useDate,
        '사유/참조': type + ' 승인 · ' + leaveReason,
        '처리자': actor.name, '등록시각': stamp
      });
    }
    var ctx1 = leaveCtx_();
    refreshBalances_(ctx1);
    var after = engSummary(empObj, ctx1.leaves, ctx1.ledger, engOptsFor_(ctx1.settings, { today: ctx1.today }));
    return {
      notice: {
        kind: 'ok',
        text: empName + '님의 ' + type + ' 신청을 승인했습니다.' +
          (days > 0 ? ' (' + after.usableLabel + ' 현재 잔여 ' + after.usableNow + '일 / 예정 반영 후 ' + after.usableAfter + '일)' : ' (차감 없음 — 잔여 변동 없음)')
      }
    };
  });
}

function adminAdjustLeave_(actor, req) {
  return withLock_(function () {
    var loginId = str(req.loginId);
    var delta = Number(req.delta);
    var reason = str(req.reason);
    var bucket = str(req.bucket) === '연차' ? '연차' : '월차';
    if (!loginId) throw apiError_('직원을 선택해 주세요.', 'BAD_REQUEST');
    if (!isFinite(delta) || delta === 0) throw apiError_('조정 일수를 입력해 주세요. (예: +1, -0.5)', 'BAD_REQUEST');
    if (Math.abs(delta * 4 - Math.round(delta * 4)) > 1e-9) throw apiError_('조정 일수는 0.25일 단위로 입력해 주세요.', 'BAD_REQUEST');
    if (Math.abs(delta) > 30) throw apiError_('한 번에 30일을 넘게 조정할 수 없습니다.', 'BAD_REQUEST');
    if (!reason) throw apiError_('조정 사유를 입력해 주세요.', 'BAD_REQUEST');

    var tEmp = readTable_(SHEETS.EMP);
    var erow = findEmpRow_(tEmp, loginId);
    if (!erow) throw apiError_('직원 계정을 찾을 수 없습니다.', 'NOT_FOUND');
    var name = str(erow['이름']);
    var ctx0 = leaveCtx_();
    var before = engSummary(rowToEmp_(erow), ctx0.leaves, ctx0.ledger, engOptsFor_(ctx0.settings, { today: ctx0.today }));
    var beforeDays = bucket === '연차' ? before.annual.remaining : before.monthly.remaining;
    if (beforeDays + delta < 0) {
      throw apiError_('조정 후 ' + bucket + ' 잔여가 0일 미만이 될 수 없습니다. (현재 ' + beforeDays + '일)', 'BAD_REQUEST');
    }

    var stamp = stampStr_(new Date());
    appendRow_(getSheet_(SHEETS.LEDGER), {
      '이력ID': 'M' + Utilities.formatDate(new Date(), TZ, 'yyyyMMddHHmmss') + Math.floor(Math.random() * 900 + 100),
      '일자': stamp.slice(0, 10),
      '사번': str(erow['사번']), '이름': name,
      '구분': '관리자조정', '변동일수': round1(delta),
      '적용월/사용일': bucket === '연차' ? stamp.slice(0, 10) : '-',
      '사유/참조': '[' + bucket + '] ' + reason,
      '처리자': actor.name, '등록시각': stamp
    });
    var ctx1 = leaveCtx_();
    refreshBalances_(ctx1);
    var after = engSummary(rowToEmp_(erow), ctx1.leaves, ctx1.ledger, engOptsFor_(ctx1.settings, { today: ctx1.today }));
    var afterDays = bucket === '연차' ? after.annual.remaining : after.monthly.remaining;
    return {
      notice: {
        kind: 'ok',
        text: name + '님의 ' + bucket + '를 ' + (delta > 0 ? '+' : '') + delta + '일 조정했습니다. (' + beforeDays + '일 → ' + afterDays + '일 · 현재 잔여 ' + after.usableNow + '일)'
      }
    };
  });
}

/**
 * 개근·1주년 정산 공통 로직 (지정한 날짜 기준)
 *  · 각 직원의 입사일 응당일 회차(1~11회) 중 아직 이력이 없는 회차를 확인해
 *    해당 1개월 기간에 결근(미출근 평일 중 휴가 없음)이 없으면 월차를 부여합니다.
 *  · 1주년(이후 매년) 도래 시 연차 15일을 부여하고 이력에 남깁니다.
 */
function runGrantCycle_(actorName) {
  return withLock_(function () {
    var ctx = leaveCtx_();
    var settings = ctx.settings;
    var today = ctx.today;
    var annualDays = Number(settings.annualGrantDays) > 0 ? Number(settings.annualGrantDays) : ENG_DEFAULT_ANNUAL;
    var grantDays = Number(settings.monthlyGrantDays) > 0 ? Number(settings.monthlyGrantDays) : 1;
    var holi = engOptsFor_(settings).holidays;
    var stamp = stampStr_(new Date());

    var ledgerT = readTable_(SHEETS.LEDGER);
    var existing = {};
    ledgerT.rows.map(rowToLedger_).forEach(function (x) { existing[x.id] = true; });

    var emps = readTable_(SHEETS.EMP).rows.map(rowToEmp_)
      .filter(function (e) { return e.status !== '비활성' && e.status !== '퇴사'; });
    var granted = [], anniversary = [], skipped = [];

    emps.forEach(function (emp) {
      if (!isValidDate_(emp.hireDate)) {
        skipped.push({ loginId: emp.loginId, name: emp.name, reason: '입사일 없음' });
        return;
      }
      // 1) 1년 미만 월차 회차
      engRounds(emp.hireDate).forEach(function (r) {
        if (r.due > today) return;
        var gid = 'G-' + emp.loginId + '-M' + r.round;
        if (existing[gid]) return;
        var missed = missedWeekdays_(emp.loginId, r.start, r.end, ctx, holi, today);
        if (missed.length) {
          var sample = missed.slice(0, 3).map(function (d) { return d.slice(5); }).join(', ');
          skipped.push({
            loginId: emp.loginId, name: emp.name,
            reason: r.round + '회차(' + r.start + '~' + r.end + ') 결근 ' + missed.length + '일 (' + sample + (missed.length > 3 ? ' 외' : '') + ')'
          });
          return;
        }
        appendRow_(ledgerT.sheet, {
          '이력ID': gid, '일자': r.due, '사번': emp.loginId, '이름': emp.name,
          '구분': '개근월차', '변동일수': grantDays,
          '적용월/사용일': r.due,
          '사유/참조': r.round + '회차(' + r.start + '~' + r.end + ') 개근',
          '처리자': actorName, '등록시각': stamp
        });
        existing[gid] = true;
        granted.push({ loginId: emp.loginId, name: emp.name, kind: '월차', round: r.round, due: r.due, days: grantDays });
      });

      // 2) 1주년(이후 매년) 연차
      for (var n = 1; n <= 60; n++) {
        var ann = engAnniversary(emp.hireDate, n);
        if (!ann || ann > today) break;
        var aid = 'A-' + emp.loginId + '-Y' + n;
        if (existing[aid]) continue;
        var expiry = engAddDays(engAnniversary(emp.hireDate, n + 1), -1);
        appendRow_(ledgerT.sheet, {
          '이력ID': aid, '일자': ann, '사번': emp.loginId, '이름': emp.name,
          '구분': '연차부여', '변동일수': annualDays,
          '적용월/사용일': ann,
          '사유/참조': (n === 1 ? '1주년' : n + '주년') + ' 연차 ' + annualDays + '일 (사용기한 ' + expiry + ')',
          '처리자': actorName, '등록시각': stamp
        });
        existing[aid] = true;
        anniversary.push({ loginId: emp.loginId, name: emp.name, year: n, date: ann, days: annualDays, expiry: expiry });
      }
    });

    var ctx2 = leaveCtx_();
    var changed = refreshBalances_(ctx2);
    return {
      asOf: today, grantDays: grantDays, annualDays: annualDays,
      granted: granted, anniversary: anniversary, skipped: skipped, changed: changed,
      notice: {
        kind: 'ok',
        text: today + ' 기준 정산 — 월차 ' + granted.length + '건, 연차 발생 ' + anniversary.length + '건, 제외 ' + skipped.length + '명'
      }
    };
  });
}

/** 관리자 화면 [개근·연차 정산 실행] / 기존 adminGrantMonthly 호환 */
function adminGrantMonthly_(actor, req) {
  return runGrantCycle_(actor.name + '(수동)');
}

/** 관리자 직접 등록 (과거·예정 휴가 내역) */
function adminAddLeave_(actor, req) {
  return withLock_(function () {
    var loginId = str(req.loginId).toLowerCase();
    var type = str(req.type);
    if (!loginId) throw apiError_('직원을 선택해 주세요.', 'BAD_REQUEST');
    if (LEAVE_TYPES.indexOf(type) < 0) throw apiError_('휴가 종류가 올바르지 않습니다.', 'BAD_REQUEST');
    var date = cellDate_(req.date);
    if (!isValidDate_(date)) throw apiError_('사용일을 올바르게 입력해 주세요.', 'BAD_REQUEST');
    var reason = str(req.reason) || '관리자 등록';
    if (reason.length > 200) throw apiError_('사유는 200자 이내로 입력해 주세요.', 'BAD_REQUEST');
    var days = engTypeDays(type, req.days);
    var status = str(req.status) === '대기' ? '대기' : '승인';

    var tEmp = readTable_(SHEETS.EMP);
    var erow = findEmpRow_(tEmp, loginId);
    if (!erow) throw apiError_('직원 계정을 찾을 수 없습니다.', 'NOT_FOUND');
    var emp = rowToEmp_(erow);

    var ctx0 = leaveCtx_();
    for (var i = 0; i < ctx0.leaves.length; i++) {
      var l = ctx0.leaves[i];
      if (l.loginId === emp.loginId && l.date === date && (l.status === '대기' || l.status === '승인')) {
        throw apiError_('해당 날짜에 이미 신청 또는 승인된 휴가가 있습니다. (' + l.type + ', ' + l.status + ')', 'DUPLICATE');
      }
    }
    if (status === '승인' && days > 0 && date >= ctx0.today) {
      var av = availableForDate_(emp, ctx0, date);
      if (av.days < days) throw apiError_(emp.name + '님의 ' + av.label + ' 잔여가 부족합니다. (잔여 ' + av.days + '일 / 필요 ' + days + '일)', 'INSUFFICIENT_BALANCE');
    }

    var now = new Date();
    var stamp = stampStr_(now);
    var id = 'A' + Utilities.formatDate(now, TZ, 'yyyyMMddHHmmss') + Math.floor(Math.random() * 900 + 100);
    appendRow_(getSheet_(SHEETS.LEAVE), {
      '신청ID': id, '신청시각': stamp, '사번': emp.loginId, '이름': emp.name,
      '종류': type, '일수': days, '사용일': date, '사유': reason,
      '상태': status, '처리자': status === '승인' ? actor.name + '(직접등록)' : '', '처리시각': status === '승인' ? stamp : '', '반려사유': ''
    });
    if (status === '승인' && days > 0) {
      appendRow_(getSheet_(SHEETS.LEDGER), {
        '이력ID': 'U-' + id, '일자': stamp.slice(0, 10), '사번': emp.loginId, '이름': emp.name,
        '구분': '휴가사용', '변동일수': -days, '적용월/사용일': date,
        '사유/참조': type + ' 직접등록 · ' + reason, '처리자': actor.name, '등록시각': stamp
      });
    }
    var ctx1 = leaveCtx_();
    refreshBalances_(ctx1);
    var s = engSummary(emp, ctx1.leaves, ctx1.ledger, engOptsFor_(ctx1.settings, { today: ctx1.today }));
    return {
      notice: {
        kind: 'ok',
        text: emp.name + '님 ' + type + ' ' + (date <= ctx1.today ? '' : '예정 ') + '내역을 등록했습니다. (현재 잔여 ' + s.usableNow + '일 / 예정 반영 후 ' + s.usableAfter + '일)'
      }
    };
  });
}

/** 1주년 정산 상태 변경 */
function adminAnniversaryStatus_(actor, req) {
  return withLock_(function () {
    var loginId = str(req.loginId).toLowerCase();
    var status = str(req.status);
    var note = str(req.note);
    if (!loginId) throw apiError_('직원을 선택해 주세요.', 'BAD_REQUEST');
    if (ANNIV_STATUSES.indexOf(status) < 0) throw apiError_('정산 상태가 올바르지 않습니다.', 'BAD_REQUEST');
    if (note.length > 200) throw apiError_('비고는 200자 이내로 입력해 주세요.', 'BAD_REQUEST');
    var tEmp = readTable_(SHEETS.EMP);
    var erow = findEmpRow_(tEmp, loginId);
    if (!erow) throw apiError_('직원 계정을 찾을 수 없습니다.', 'NOT_FOUND');
    var emp = rowToEmp_(erow);
    var stamp = stampStr_(new Date());
    ensureAnnivSheet_();
    var tAnn = readTable_(SHEETS.ANNIV);
    var row = null;
    tAnn.rows.forEach(function (r) { if (str(r['사번']).toLowerCase() === loginId) row = r; });
    var obj = {
      '사번': emp.loginId, '이름': emp.name, '1주년': isValidDate_(emp.hireDate) ? engAnniversary(emp.hireDate, 1) : '',
      '정산상태': status, '비고': note, '수정시각': stamp, '수정자': actor.name
    };
    if (row) updateRow_(tAnn.sheet, row['_row'], obj);
    else appendRow_(tAnn.sheet, obj);
    return { notice: { kind: 'ok', text: emp.name + '님의 1주년 정산 상태를 [' + status + ']로 저장했습니다.' } };
  });
}

function adminEmployees_(req) {
  var ctx = leaveCtx_();
  var emps = readTable_(SHEETS.EMP).rows.map(rowToEmp_);
  return {
    employees: emps.map(function (e) {
      var p = publicEmp_(e);
      var s = summaryFor_(e, ctx);
      p.hasPassword = !!e._pwHash;
      p.summary = {
        usableNow: s.usableNow, usableAfter: s.usableAfter, usableBucket: s.usableBucket, usableLabel: s.usableLabel,
        monthly: { granted: s.monthly.granted, used: s.monthly.used, remaining: s.monthly.remaining, scheduled: s.monthly.scheduled },
        annual: { granted: s.annual.granted, used: s.annual.used, remaining: s.annual.remaining, expiry: s.annual.expiry },
        firstAnniv: s.firstAnniv, settlementDays: s.settlementDays
      };
      return p;
    }),
    settings: ctx.settings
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
        var initBucket = engBucket(hireDate, dateStr_(new Date())) === '연차' ? '연차' : '월차';
        appendRow_(getSheet_(SHEETS.LEDGER), {
          '이력ID': 'I' + Utilities.formatDate(new Date(), TZ, 'yyyyMMddHHmmss') + Math.floor(Math.random() * 900 + 100),
          '일자': nowStamp.slice(0, 10), '사번': loginId, '이름': name,
          '구분': '초기지급', '변동일수': initLeave, '적용월/사용일': initBucket === '연차' ? nowStamp.slice(0, 10) : '-',
          '사유/참조': (initBucket === '연차' ? '[연차] ' : '[월차] ') + '신규 직원 등록 시 초기 휴가 부여', '처리자': actor.name, '등록시각': nowStamp
        });
      }
      refreshBalances_();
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
    refreshBalances_();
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

// ============================================================================
// 7-1. 3.0 관리자 API — 출퇴근 수정 요청 승인 · 사내 공지사항
// ============================================================================

function adminCorrections_(req) {
  var t = readTable_(SHEETS.CORR);
  var all = t.rows.map(rowToCorrection_).map(publicCorrection_);
  var pending = all.filter(function (c) { return c.status === '대기'; })
    .sort(function (a, b) { return (a.createdAt || '').localeCompare(b.createdAt || ''); });
  var history = all.filter(function (c) { return c.status !== '대기'; })
    .sort(function (a, b) { return (b.decidedAt || b.createdAt || '').localeCompare(a.decidedAt || a.createdAt || ''); })
    .slice(0, 100);
  return { pending: pending, history: history, today: dateStr_(new Date()) };
}

function adminApproveCorrection_(actor, req) {
  return withLock_(function () {
    var id = str(req.id);
    if (!id) throw apiError_('요청 ID가 필요합니다.', 'BAD_REQUEST');
    var now = new Date();
    var stamp = stampStr_(now);
    var settings = getSettings_();
    var tCorr = readTable_(SHEETS.CORR);
    var crow = null;
    for (var i = 0; i < tCorr.rows.length; i++) { if (str(tCorr.rows[i]['요청ID']) === id) { crow = tCorr.rows[i]; break; } }
    if (!crow) throw apiError_('수정 요청을 찾을 수 없습니다.', 'NOT_FOUND');
    if (str(crow['상태']) !== '대기') throw apiError_('이미 처리된 요청입니다. (' + str(crow['상태']) + ')', 'BAD_REQUEST');
    var corr = rowToCorrection_(crow);
    var empObj = currentEmp_(corr.loginId);
    if (!empObj) throw apiError_('직원 계정을 찾을 수 없습니다: ' + corr.loginId, 'NOT_FOUND');

    var tAtt = readTable_(SHEETS.ATT);
    var recRow = null;
    var recObj = null;
    for (var k = 0; k < tAtt.rows.length; k++) {
      if (cellDate_(tAtt.rows[k]['날짜']) === corr.date && str(tAtt.rows[k]['사번']) === corr.loginId) { recRow = tAtt.rows[k]; recObj = rowToRecord_(recRow); break; }
    }
    var leaves = readTable_(SHEETS.LEAVE).rows.map(rowToLeave_);
    var lv = getMyLeaveToday_(leaves, corr.date, corr.loginId);
    var leaveType = lv ? lv.type : '';

    var newIn = corr.newCheckIn || (recObj ? recObj.checkIn : '');
    var newOut = corr.newCheckOut || (recObj ? recObj.checkOut : '');
    if (!newIn && !newOut) throw apiError_('반영할 출근/퇴근 시각이 없습니다.', 'BAD_REQUEST');
    if (newIn && newOut && hmToMin_(newOut) <= hmToMin_(newIn)) throw apiError_('퇴근 시각은 출근 시각보다 늦어야 합니다.', 'BAD_REQUEST');

    var inStatus = newIn ? classifyCheckIn_(newIn, leaveType, settings) : '';
    var outStatus = newOut ? classifyCheckOut_(newOut, leaveType, settings) : '';
    var minutes = (newIn && newOut) ? Math.max(0, hmToMin_(newOut) - hmToMin_(newIn)) : '';

    if (!recRow) {
      var rec = {
        '기록ID': corr.date + '_' + corr.loginId, '날짜': corr.date, '사번': corr.loginId, '이름': corr.name || empObj.name,
        '출근시각': newIn, '출근판정': inStatus, '출근사유': inStatus === '지각' ? corr.reason : '',
        '퇴근시각': newOut, '퇴근판정': outStatus, '퇴근사유': (outStatus === '조퇴' || outStatus === '야근') ? corr.reason : '',
        '근무시간(분)': minutes, '등록시각': stamp, '수정시각': stamp,
        'IP주소': '', 'IP판정': '', '위치좌표': '', '위치판정': '', '비고': '근태 수정 승인(' + corr.id + ')으로 생성'
      };
      appendRow_(tAtt.sheet, rec);
    } else {
      recRow['출근시각'] = newIn; recRow['출근판정'] = inStatus;
      recRow['출근사유'] = inStatus === '지각' ? corr.reason : '';
      recRow['퇴근시각'] = newOut; recRow['퇴근판정'] = outStatus;
      recRow['퇴근사유'] = (outStatus === '조퇴' || outStatus === '야근') ? corr.reason : '';
      recRow['근무시간(분)'] = minutes;
      recRow['수정시각'] = stamp;
      var prevNote = str(recRow['비고']);
      recRow['비고'] = (prevNote ? prevNote + ' / ' : '') + '근태 수정 승인(' + corr.id + ')';
      updateRow_(tAtt.sheet, recRow['_row'], recRow);
    }

    crow['상태'] = '승인';
    crow['처리자'] = actor.name;
    crow['처리시각'] = stamp;
    updateRow_(tCorr.sheet, crow['_row'], crow);
    return {
      notice: { kind: 'ok', text: corr.name + '님의 ' + corr.date + ' 근태 수정을 승인했습니다. (출근 ' + (newIn || '—') + (inStatus ? ' ' + inStatus : '') + ' / 퇴근 ' + (newOut || '—') + (outStatus ? ' ' + outStatus : '') + ')' }
    };
  });
}

function adminRejectCorrection_(actor, req) {
  return withLock_(function () {
    var id = str(req.id);
    var tCorr = readTable_(SHEETS.CORR);
    var crow = null;
    for (var i = 0; i < tCorr.rows.length; i++) { if (str(tCorr.rows[i]['요청ID']) === id) { crow = tCorr.rows[i]; break; } }
    if (!crow) throw apiError_('수정 요청을 찾을 수 없습니다.', 'NOT_FOUND');
    if (str(crow['상태']) !== '대기') throw apiError_('이미 처리된 요청입니다. (' + str(crow['상태']) + ')', 'BAD_REQUEST');
    crow['상태'] = '반려';
    crow['처리자'] = actor.name;
    crow['처리시각'] = stampStr_(new Date());
    crow['반려사유'] = str(req.reason);
    updateRow_(tCorr.sheet, crow['_row'], crow);
    return { notice: { kind: 'ok', text: str(crow['이름']) + '님의 ' + cellDate_(crow['대상날짜']) + ' 근태 수정 요청을 반려했습니다.' } };
  });
}

function adminNotices_(req) {
  var t = readTable_(SHEETS.NOTICE);
  var list = t.rows.map(rowToNotice_).filter(function (n) { return n.status !== '삭제'; });
  list.sort(function (a, b) {
    var ia = a.status === '게시' ? 1 : 0, ib = b.status === '게시' ? 1 : 0;
    if (ia !== ib) return ib - ia;
    var ma = a.important === 'Y' ? 1 : 0, mb = b.important === 'Y' ? 1 : 0;
    if (ma !== mb) return mb - ma;
    return (b.createdAt || '').localeCompare(a.createdAt || '');
  });
  return {
    notices: list.map(function (n) {
      return { id: n.id, createdAt: n.createdAt, by: n.by, title: n.title, content: n.content, important: n.important, status: n.status, updatedAt: n.updatedAt };
    })
  };
}

function adminSaveNotice_(actor, req) {
  return withLock_(function () {
    var id = str(req.id);
    var title = str(req.title);
    var content = str(req.content);
    var impRaw = req.important;
    var important = (impRaw === true || impRaw === 'Y' || impRaw === '1' || impRaw === 'on') ? 'Y' : 'N';
    var status = str(req.status) === '중지' ? '중지' : '게시';
    if (!title) throw apiError_('공지 제목을 입력해 주세요.', 'BAD_REQUEST');
    if (title.length > 100) throw apiError_('공지 제목은 100자 이내로 입력해 주세요.', 'BAD_REQUEST');
    if (!content) throw apiError_('공지 내용을 입력해 주세요.', 'BAD_REQUEST');
    if (content.length > 2000) throw apiError_('공지 내용은 2000자 이내로 입력해 주세요.', 'BAD_REQUEST');
    var now = new Date();
    var stamp = stampStr_(now);
    var t = readTable_(SHEETS.NOTICE);
    var row = null;
    for (var i = 0; i < t.rows.length; i++) { if (id && str(t.rows[i]['공지ID']) === id) { row = t.rows[i]; break; } }
    if (row) {
      row['제목'] = title; row['내용'] = content; row['중요'] = important; row['상태'] = status; row['수정시각'] = stamp;
      updateRow_(t.sheet, row['_row'], row);
      return { notice: { kind: 'ok', text: '공지사항을 수정했습니다.' + (status === '게시' ? '' : ' (상태: 중지 — 직원 화면에 보이지 않음)') } };
    }
    var nid = 'N' + Utilities.formatDate(now, TZ, 'yyyyMMddHHmmss') + Math.floor(Math.random() * 900 + 100);
    appendRow_(t.sheet, {
      '공지ID': nid, '작성시각': stamp, '작성자': actor.name, '제목': title, '내용': content,
      '중요': important, '상태': status, '수정시각': stamp
    });
    return { notice: { kind: 'ok', text: '공지사항을 등록했습니다.' + (status === '게시' ? '' : ' (상태: 중지 — 직원 화면에 보이지 않음)') } };
  });
}

function adminDeleteNotice_(actor, req) {
  return withLock_(function () {
    var id = str(req.id);
    var t = readTable_(SHEETS.NOTICE);
    var row = null;
    for (var i = 0; i < t.rows.length; i++) { if (str(t.rows[i]['공지ID']) === id) { row = t.rows[i]; break; } }
    if (!row) throw apiError_('공지사항을 찾을 수 없습니다.', 'NOT_FOUND');
    row['상태'] = '삭제';
    row['수정시각'] = stampStr_(new Date());
    updateRow_(t.sheet, row['_row'], row);
    return { notice: { kind: 'ok', text: '공지사항을 삭제했습니다.' } };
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
  if (input.annualGrantDays !== undefined) {
    var ad = Number(input.annualGrantDays);
    if (!isFinite(ad) || ad <= 0 || ad > 30) throw apiError_('1주년 연차 일수는 0보다 크고 30 이하로 입력해 주세요.', 'BAD_REQUEST');
    out.annualGrantDays = String(round1(ad));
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
  if (input.allowedIps !== undefined) {
    var ips = parseIpRules(input.allowedIps);
    var badIp = ips.filter(function (x) { return !validIpRule_(x); });
    if (badIp.length) throw apiError_('사내 IP 형식이 올바르지 않습니다: ' + badIp[0] + ' (예: 211.234.56.78, 203.0.113.*)', 'BAD_REQUEST');
    out.allowedIps = ips.join(',');
  }
  if (input.accessMode !== undefined) {
    var am = String(input.accessMode || 'log');
    if (am !== 'log' && am !== 'block') throw apiError_('IP·위치 미일치 처리 방식이 올바르지 않습니다.', 'BAD_REQUEST');
    out.accessMode = am;
  }
  if (input.geoEnabled !== undefined) out.geoEnabled = String(input.geoEnabled) === '1' ? '1' : '0';
  ['geoLat', 'geoLng'].forEach(function (k) { if (input[k] !== undefined) out[k] = String(input[k] === null || input[k] === undefined ? '' : input[k]).trim(); });
  if (input.geoRadius !== undefined) {
    var gr = Number(input.geoRadius);
    if (!isFinite(gr) || gr <= 0 || gr > 100000) throw apiError_('GPS 허용 반경은 1~100000m 사이로 입력해 주세요.', 'BAD_REQUEST');
    out.geoRadius = String(Math.round(gr));
  }
  var gLat = out.geoLat === '' || out.geoLat === undefined ? null : Number(out.geoLat);
  var gLng = out.geoLng === '' || out.geoLng === undefined ? null : Number(out.geoLng);
  if ((out.geoLat !== '' && out.geoLat !== undefined && !isFinite(gLat)) || (out.geoLng !== '' && out.geoLng !== undefined && !isFinite(gLng))) throw apiError_('사무실 위도·경도는 숫자로 입력해 주세요.', 'BAD_REQUEST');
  if (gLat !== null && (gLat < -90 || gLat > 90)) throw apiError_('위도는 -90 ~ 90 사이여야 합니다.', 'BAD_REQUEST');
  if (gLng !== null && (gLng < -180 || gLng > 180)) throw apiError_('경도는 -180 ~ 180 사이여야 합니다.', 'BAD_REQUEST');
  if (String(out.geoEnabled) === '1' && (gLat === null || gLng === null)) throw apiError_('GPS 위치 제한을 사용하려면 사무실 위도·경도를 입력해 주세요.', 'BAD_REQUEST');
  if (input.lunchEnabled !== undefined) out.lunchEnabled = String(input.lunchEnabled) === '0' ? '0' : '1';
  if (input.lunchMinMinutes !== undefined) {
    var lm = Number(input.lunchMinMinutes);
    if (!isFinite(lm) || lm < 0 || lm > 720) throw apiError_('점심 차감 기준 시간은 0~720분 사이로 입력해 주세요.', 'BAD_REQUEST');
    out.lunchMinMinutes = String(Math.round(lm));
  }
  if (input.lunchDeductMinutes !== undefined) {
    var ld = Number(input.lunchDeductMinutes);
    if (!isFinite(ld) || ld < 0 || ld > 240) throw apiError_('점심 차감 시간은 0~240분 사이로 입력해 주세요.', 'BAD_REQUEST');
    out.lunchDeductMinutes = String(Math.round(ld));
  }
  if (input.promotionDays !== undefined) {
    var pd = Number(input.promotionDays);
    if (!isFinite(pd) || pd < 0 || pd > 365) throw apiError_('연차 사용 촉진 알림 기간은 0~365일 사이로 입력해 주세요.', 'BAD_REQUEST');
    out.promotionDays = String(Math.round(pd));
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

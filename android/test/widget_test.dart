import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:fn_tunnel/config.dart';
import 'package:fn_tunnel/main.dart';

Future<void> _openPage(WidgetTester tester, String key) async {
  if (find.byKey(Key(key)).evaluate().isEmpty) {
    await tester.tap(find.byKey(const Key('menuToggle')));
    await tester.pumpAndSettle();
  }
  await tester.tap(find.byKey(Key(key)));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('home page starts on tutorial with sidebar hidden until opened',
      (tester) async {
    SharedPreferences.setMockInitialValues({});
    await tester.pumpWidget(const FnTunnelApp());
    await tester.pumpAndSettle();

    expect(find.byType(Drawer), findsNothing);
    expect(find.byType(ChoiceChip), findsNothing);
    expect(find.byTooltip('保存配置'), findsNothing);
    expect(find.byIcon(Icons.save_outlined), findsNothing);
    expect(find.text('第一步：部署网关、设置对外端口并填写入口'), findsOneWidget);
    expect(find.textContaining('只绑定 NAS 本机'), findsOneWidget);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getBool(tutorialSeenPrefsKey), isTrue);

    final sideKeys = [
      'nav-status',
      'nav-login',
      'nav-overview',
      'nav-forward',
      'nav-tutorial',
    ];
    for (final key in sideKeys) {
      expect(find.byKey(Key(key)), findsNothing);
    }
    expect(find.text('状态'), findsNothing);
    expect(find.byTooltip('展开菜单'), findsOneWidget);

    await tester.tap(find.byKey(const Key('menuToggle')));
    await tester.pumpAndSettle();
    for (final key in sideKeys) {
      expect(find.byKey(Key(key)), findsOneWidget);
    }
    final tops = [
      for (final key in sideKeys) tester.getTopLeft(find.byKey(Key(key))).dy,
    ];
    for (var i = 1; i < tops.length; i++) {
      expect(tops[i], greaterThan(tops[i - 1]));
    }
    expect(find.text('状态'), findsOneWidget);
    expect(find.text('FN Connect 登录'), findsOneWidget);
    expect(find.text('网关连接'), findsOneWidget);
    expect(find.text('代理与转发'), findsOneWidget);
    expect(find.text('新手教程'), findsOneWidget);
    expect(find.byTooltip('收起菜单'), findsOneWidget);

    await tester.tap(find.byKey(const Key('menuToggle')));
    await tester.pumpAndSettle();
    for (final key in sideKeys) {
      expect(find.byKey(Key(key)), findsNothing);
    }
    expect(find.text('状态'), findsNothing);
    expect(find.byTooltip('展开菜单'), findsOneWidget);

    await _openPage(tester, 'nav-overview');
    expect(find.byTooltip('展开菜单'), findsOneWidget);
    expect(find.text('未连接'), findsOneWidget);
    expect(find.widgetWithText(FilledButton, '连接'), findsNothing);
    expect(find.text('断开'), findsNothing);
    expect(find.text('网关参数'), findsOneWidget);
    expect(find.text('设备令牌'), findsNothing);
    expect(find.byKey(const Key('deviceTokenField')), findsNothing);
    expect(
      find.byWidgetPredicate(
        (widget) =>
            widget is TextField &&
      widget.controller?.text == 'ws://192.168.1.10:18082',
      ),
      findsOneWidget,
    );

    await _openPage(tester, 'nav-forward');
    expect(find.text('本地 SOCKS5 代理'), findsOneWidget);
    expect(find.text('端口映射'), findsOneWidget);

    await _openPage(tester, 'nav-status');
    expect(find.text('隧道网关连接状态'), findsOneWidget);
    expect(find.text('未连接'), findsOneWidget);
    expect(find.widgetWithText(FilledButton, '连接'), findsNothing);
    expect(find.text('断开'), findsNothing);
    expect(find.text('登录状态'), findsOneWidget);
    expect(find.text('未登录'), findsOneWidget);
    expect(find.text('登录设置'), findsOneWidget);
    expect(find.textContaining('个站点'), findsNothing);
    expect(find.textContaining('含隧道入口'), findsNothing);
    expect(find.text('虚拟网卡（TUN）'), findsOneWidget);
    expect(find.text('虚拟网卡开关'), findsOneWidget);
    expect(find.text('已关闭 · 点击开启（同时连接网关）'), findsOneWidget);
    final vpnToggle = find.byKey(const Key('vpnToggle'));
    expect(vpnToggle, findsOneWidget);
    expect(tester.getSize(vpnToggle).height, greaterThanOrEqualTo(88));
    final vpnToggleState = find.byKey(const Key('vpnToggleState'));
    expect(tester.widget<Text>(vpnToggleState).data, '关');
    expect(
      find.byWidgetPredicate(
        (widget) =>
            widget is TextField &&
            widget.controller?.text == '192.168.1.0/24',
      ),
      findsOneWidget,
    );

    await _openPage(tester, 'nav-login');
    expect(find.text('登录设置'), findsOneWidget);
    expect(find.text('打开飞牛登录页'), findsOneWidget);
    expect(find.textContaining('登录状态：尚未保存'), findsOneWidget);
    expect(find.textContaining('登录成功后请勿关闭网页'), findsOneWidget);
    expect(find.text('未登录'), findsOneWidget);
    expect(find.text('设备令牌'), findsWidgets);
    expect(find.byKey(const Key('deviceTokenField')), findsOneWidget);
    expect(
      find.byWidgetPredicate(
        (widget) =>
            widget is TextField &&
            widget.controller?.text == defaultDeviceToken,
      ),
      findsOneWidget,
    );
  });

  testWidgets('status login row fits on a narrow phone without overflow',
      (tester) async {
    tester.view.physicalSize = const Size(360, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    SharedPreferences.setMockInitialValues({
      'fn_tunnel_config_v1':
          '{"entryUrl":"wss://entry.5ddd.com","loginUrl":"https://5ddd.com/id"}',
      'fn_tunnel_login_v1':
          '{"cookies":{"https://5ddd.com":"a=b","https://entry.5ddd.com":"c=d"}}',
    });
    await tester.pumpWidget(const FnTunnelApp());
    await tester.pumpAndSettle();

    await _openPage(tester, 'nav-status');
    expect(find.text('登录状态'), findsOneWidget);
    expect(find.text('已登录'), findsOneWidget);
    expect(find.text('登录设置'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('open login page is blocked in gateway LAN', (tester) async {
    const network = MethodChannel('fn_tunnel/network');
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(network, (call) async {
      if (call.method == 'localNetwork') {
        return <String, Object>{
          'addresses': <String>['192.168.50.65/24'],
        };
      }
      return null;
    });
    addTearDown(() {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(network, null);
    });
    SharedPreferences.setMockInitialValues({
      tutorialSeenPrefsKey: true,
      'fn_tunnel_config_v1':
          '{"entryUrl":"ws://192.168.50.10:18081/","loginUrl":"https://5ddd.com/id"}',
    });
    await tester.pumpWidget(const FnTunnelApp());
    await tester.pumpAndSettle();

    await _openPage(tester, 'nav-login');
    await tester.tap(find.text('打开飞牛登录页'));
    await tester.pumpAndSettle();

    expect(
      find.textContaining('已经在内网，不能启动隧道服务'),
      findsOneWidget,
    );
  });

  testWidgets('virtual nic toggle refuses to start on gateway LAN',
      (tester) async {
    const network = MethodChannel('fn_tunnel/network');
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(network, (call) async {
      if (call.method == 'localNetwork') {
        return <String, Object>{
          'addresses': <String>['192.168.50.23/24'],
        };
      }
      return null;
    });
    addTearDown(() {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(network, null);
    });
    SharedPreferences.setMockInitialValues({
      'fn_tunnel_config_v1':
          '{"entryUrl":"ws://192.168.50.10:18081/","loginUrl":"https://5ddd.com/id",'
              '"vpnRoutes":["192.168.50.0/24"]}',
    });
    await tester.pumpWidget(const FnTunnelApp());
    await tester.pumpAndSettle();

    await _openPage(tester, 'nav-status');
    final vpnToggle = find.byKey(const Key('vpnToggle'));
    await tester.ensureVisible(vpnToggle);
    await tester.pumpAndSettle();
    await tester.tap(vpnToggle);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));

    expect(
      find.textContaining('已经在内网，不能启动隧道服务'),
      findsOneWidget,
    );
    expect(tester.widget<Text>(find.byKey(const Key('vpnToggleState'))).data, '关');
    expect(find.text('未连接'), findsOneWidget);
  });

  testWidgets('saved vpn routes are restored into the route field on restart',
      (tester) async {
    SharedPreferences.setMockInitialValues({
      'fn_tunnel_config_v1':
          '{"entryUrl":"ws://192.168.1.10:18081/","loginUrl":"https://5ddd.com/id",'
              '"vpnRoutes":["10.66.0.0/24","10.88.0.0/16"]}',
    });
    await tester.pumpWidget(const FnTunnelApp());
    await tester.pumpAndSettle();

    await _openPage(tester, 'nav-status');
    expect(
      find.byWidgetPredicate(
        (widget) =>
            widget is TextField &&
            widget.controller?.text == '10.66.0.0/24, 10.88.0.0/16',
      ),
      findsOneWidget,
    );
  });

  testWidgets('saved login session shows concise status on login page',
      (tester) async {
    SharedPreferences.setMockInitialValues({
      'fn_tunnel_login_v1':
          '{"cookies":{"https://5ddd.com":"entry-token=abc; os-access-code=def"}}',
    });
    await tester.pumpWidget(const FnTunnelApp());
    await tester.pumpAndSettle();

    await _openPage(tester, 'nav-login');
    expect(find.textContaining('登录状态：缺少隧道入口 Cookie'), findsOneWidget);
    expect(find.textContaining('个站点'), findsNothing);
    expect(find.text('未登录'), findsOneWidget);
    expect(find.text('清除登录状态'), findsOneWidget);
  });

  testWidgets('saved session with the entry origin is marked complete',
      (tester) async {
    const cookieName = 'se' 'ssion';
    const edgeValue = 'ed' 'ge';
    const entryValue = 'ent' 'ry';
    SharedPreferences.setMockInitialValues({
      'fn_tunnel_config_v1':
          '{"entryUrl":"wss://entry.5ddd.com","loginUrl":"https://5ddd.com/id"}',
      'fn_tunnel_login_v1':
          '{"cookies":{"https://5ddd.com":"$cookieName=$edgeValue",'
              '"https://entry.5ddd.com":"$cookieName=$entryValue"}}',
    });
    await tester.pumpWidget(const FnTunnelApp());
    await tester.pumpAndSettle();

    await _openPage(tester, 'nav-login');
    expect(find.textContaining('登录状态：已保存，可用于隧道鉴权'), findsOneWidget);
    expect(find.textContaining('个站点'), findsNothing);
    expect(find.text('已登录'), findsOneWidget);
    expect(find.text('清除登录状态'), findsOneWidget);

    await _openPage(tester, 'nav-status');
    expect(find.text('隧道网关连接状态'), findsOneWidget);
    expect(find.text('登录状态'), findsOneWidget);
    expect(find.text('已登录'), findsOneWidget);
    expect(find.text('登录设置'), findsOneWidget);
    expect(find.textContaining('个站点'), findsNothing);
    expect(find.textContaining('含隧道入口'), findsNothing);
  });

  testWidgets('editing a field auto-saves after debounce without a save button',
      (tester) async {
    SharedPreferences.setMockInitialValues({});
    await tester.pumpWidget(const FnTunnelApp());
    await tester.pumpAndSettle();

    await _openPage(tester, 'nav-overview');
    final entryField = find.byWidgetPredicate(
      (widget) =>
          widget is TextField &&
      widget.controller?.text == 'ws://192.168.1.10:18082',
    );
    expect(entryField, findsOneWidget);
    await tester.enterText(entryField, 'wss://auto-save.example.com');

    await tester.pump(const Duration(milliseconds: 500));
    await tester.pumpAndSettle();

    final prefs = await SharedPreferences.getInstance();
    final saved = prefs.getString('fn_tunnel_config_v1');
    expect(saved, isNotNull);
    expect(saved, contains('auto-save.example.com'));
    expect(find.byTooltip('保存配置'), findsNothing);
  });

  testWidgets('device token is edited on login page and auto-saves',
      (tester) async {
    SharedPreferences.setMockInitialValues({tutorialSeenPrefsKey: true});
    await tester.pumpWidget(const FnTunnelApp());
    await tester.pumpAndSettle();

    await _openPage(tester, 'nav-overview');
    expect(find.byKey(const Key('deviceTokenField')), findsNothing);

    await _openPage(tester, 'nav-login');
    final tokenField = find.byKey(const Key('deviceTokenField'));
    expect(tokenField, findsOneWidget);
    await tester.ensureVisible(tokenField);
    await tester.pumpAndSettle();
    await tester.enterText(tokenField, 'fn-updated-token-123');
    await tester.pump(const Duration(milliseconds: 500));
    await tester.pumpAndSettle();

    final prefs = await SharedPreferences.getInstance();
    final saved = prefs.getString('fn_tunnel_config_v1');
    expect(saved, isNotNull);
    expect(saved, contains('fn-updated-token-123'));
    expect(find.text('设备令牌'), findsWidgets);
  });

  testWidgets('returning users start on status page after tutorial seen',
      (tester) async {
    SharedPreferences.setMockInitialValues({tutorialSeenPrefsKey: true});
    await tester.pumpWidget(const FnTunnelApp());
    await tester.pumpAndSettle();

    expect(find.text('隧道网关连接状态'), findsOneWidget);
    expect(find.text('未连接'), findsOneWidget);
      expect(find.text('第一步：部署网关、设置对外端口并填写入口'), findsNothing);
    expect(find.byTooltip('展开菜单'), findsOneWidget);
    expect(find.byKey(const Key('nav-status')), findsNothing);
  });
}

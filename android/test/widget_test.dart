import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:fn_tunnel/main.dart';

void main() {
  testWidgets('home page renders all sections', (tester) async {
    SharedPreferences.setMockInitialValues({});
    await tester.pumpWidget(const FnTunnelApp());
    await tester.pumpAndSettle();

    expect(find.text('FN Tunnel'), findsOneWidget);
    expect(find.text('连接'), findsOneWidget);
    expect(find.text('DISCONNECTED'), findsOneWidget);
    expect(find.text('网关连接'), findsOneWidget);

    final scrollable = find.byType(Scrollable).first;
    await tester.scrollUntilVisible(
      find.text('本地 SOCKS5 代理'),
      200,
      scrollable: scrollable,
    );
    expect(find.text('本地 SOCKS5 代理'), findsOneWidget);

    await tester.scrollUntilVisible(
      find.text('FN Connect 登录'),
      200,
      scrollable: scrollable,
    );
    expect(find.text('FN Connect 登录'), findsOneWidget);
  });
}

import 'react-native-get-random-values';
import { registerRootComponent } from 'expo';
import { Ionicons } from '@expo/vector-icons';
import { MenuProvider } from 'react-native-popup-menu';
import { usePreventScreenCapture } from 'expo-screen-capture';
import { NavigationContainer } from '@react-navigation/native';
import { createStackNavigator } from '@react-navigation/stack';
import React, { useRef, useState, useEffect, useContext } from 'react';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { Text, View, Appearance, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';

import Chat from './screens/Chat';
import Help from './screens/Help';
import Chats from './screens/Chats';
import Login from './screens/Login';
import Users from './screens/Users';
import About from './screens/About';
import Group from './screens/Group';
import Admin from './screens/Admin';
import SignUp from './screens/SignUp';
import Profile from './screens/Profile';
import Account from './screens/Account';
import Friends from './screens/Friends';
import Devices from './screens/Devices';
import Settings from './screens/Settings';
import ChatInfo from './screens/ChatInfo';
import { colors } from './config/constants';
import ChatMenu from './components/ChatMenu';
import LockScreen from './screens/LockScreen';
import { devicesApi } from './api/devicesApi';
import ChatHeader from './components/ChatHeader';
import { AUTH_STATUS } from './platform/security/authSession';
import QaBanner, { isQaCaptureEnabled } from './components/QaBanner';
import { configureNotifications } from './services/notificationService';
import { BiometricLockContext, BiometricLockProvider } from './contexts/BiometricLockContext';
import { UnreadMessagesContext, UnreadMessagesProvider } from './contexts/UnreadMessagesContext';
import {
  AuthenticatedUserContext,
  AuthenticatedUserProvider,
} from './contexts/AuthenticatedUserContext';
import {
  INTEGRITY_WARNINGS,
  checkDeviceIntegrity,
  reportIntegrityFindings,
} from './platform/integrity';

// The UI only has a light palette; without this, system dark mode recolors native widgets.
Appearance.setColorScheme('light');

const Stack = createStackNavigator();
const Tab = createBottomTabNavigator();

const TabNavigator = () => {
  const { unreadCount } = useContext(UnreadMessagesContext);

  return (
    <Tab.Navigator
      screenOptions={({ route }) => ({
        tabBarIcon: ({ focused, color, size }) => {
          let iconName = route.name === 'Chats' ? 'chatbubbles' : 'settings';
          iconName += focused ? '' : '-outline';
          return <Ionicons name={iconName} size={size} color={color} />;
        },
        tabBarAccessibilityLabel: route.name,
        tabBarActiveTintColor: colors.primary,
        tabBarInactiveTintColor: 'gray',
        headerShown: true,
      })}
    >
      <Tab.Screen
        name="Chats"
        options={{
          tabBarAccessibilityLabel: 'Trò chuyện',
          tabBarBadge: unreadCount > 0 ? unreadCount : null,
          title: 'Trò chuyện',
        }}
      >
        {() => <Chats />}
      </Tab.Screen>
      <Tab.Screen
        name="Settings"
        component={Settings}
        options={{ tabBarAccessibilityLabel: 'Cài đặt', title: 'Cài đặt' }}
      />
    </Tab.Navigator>
  );
};

const MainStack = () => (
  <Stack.Navigator>
    <Stack.Screen name="Home" component={TabNavigator} options={{ headerShown: false }} />
    <Stack.Screen
      name="Chat"
      component={Chat}
      options={({ route }) => ({
        headerTitle: () => (
          <ChatHeader
            chatName={route.params.chatName}
            chatId={route.params.id}
            peerUserId={route.params?.peerUserId}
          />
        ),
        headerRight: () => (
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <ChatMenu chatName={route.params.chatName} chatId={route.params.id} />
          </View>
        ),
      })}
    />
    <Stack.Screen name="Users" component={Users} options={{ title: 'Tìm người dùng' }} />
    <Stack.Screen name="Profile" component={Profile} options={{ title: 'Hồ sơ' }} />
    <Stack.Screen name="About" component={About} options={{ title: 'Giới thiệu' }} />
    <Stack.Screen name="Help" component={Help} options={{ title: 'Trợ giúp' }} />
    <Stack.Screen name="Account" component={Account} options={{ title: 'Tài khoản' }} />
    <Stack.Screen name="Devices" component={Devices} options={{ title: 'Thiết bị & Phiên' }} />
    <Stack.Screen name="Admin" component={Admin} options={{ title: 'Quản trị' }} />
    <Stack.Screen name="Group" component={Group} options={{ title: 'Nhóm mới' }} />
    <Stack.Screen name="ChatInfo" component={ChatInfo} options={{ title: 'Thông tin trò chuyện' }} />
    <Stack.Screen name="Friends" component={Friends} options={{ title: 'Bạn bè' }} />
  </Stack.Navigator>
);

const LockStack = () => (
  <Stack.Navigator screenOptions={{ headerShown: false }}>
    <Stack.Screen name="LockScreen" component={LockScreen} />
  </Stack.Navigator>
);

const AuthStack = () => (
  <Stack.Navigator screenOptions={{ headerShown: false }}>
    <Stack.Screen name="Login" component={Login} />
    <Stack.Screen name="SignUp" component={SignUp} />
  </Stack.Navigator>
);

const PrivacyCover = () => (
  <View style={styles.privacyCover} testID="privacy-cover">
    <Ionicons name="lock-closed" size={48} color="white" />
  </View>
);

const RootNavigator = () => {
  const { sessionId, status, user } = useContext(AuthenticatedUserContext);
  const { covered, locked } = useContext(BiometricLockContext);
  const [integrityKinds, setIntegrityKinds] = useState([]);
  const [dismissedBanner, setDismissedBanner] = useState(false);
  const reportedSessionRef = useRef(null);

  useEffect(() => {
    let active = true;

    checkDeviceIntegrity()
      .then((result) => {
        if (active && result && Array.isArray(result.kinds)) {
          setIntegrityKinds(result.kinds);
        }
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (status !== AUTH_STATUS.AUTHENTICATED) {
      reportedSessionRef.current = null;
      return;
    }

    const reportKey = sessionId || 'authenticated';

    if (integrityKinds.length > 0 && reportedSessionRef.current !== reportKey) {
      reportedSessionRef.current = reportKey;
      reportIntegrityFindings({
        kinds: integrityKinds,
        reportEvent: devicesApi.reportSecurityEvent,
      });
    }
  }, [integrityKinds, sessionId, status]);

  if (typeof user === 'undefined') {
    return (
      <View style={styles.loading}>
        <ActivityIndicator size="large" />
      </View>
    );
  }

  let content = <AuthStack />;

  if (user) {
    content = locked ? <LockStack /> : <MainStack />;
  }

  return (
    <View style={styles.root}>
      <QaBanner />
      {integrityKinds.length > 0 && !dismissedBanner ? (
        <View
          accessibilityRole="alert"
          style={styles.integrityBanner}
          testID="integrity-warning-banner"
        >
          <Ionicons name="warning-outline" size={18} color="#92400E" />
          <Text style={styles.integrityText}>
            {integrityKinds.map((kind) => INTEGRITY_WARNINGS[kind]).filter(Boolean).join(' ')}
          </Text>
          <TouchableOpacity
            accessibilityLabel="Đóng cảnh báo bảo mật"
            accessibilityRole="button"
            onPress={() => setDismissedBanner(true)}
          >
            <Ionicons name="close" size={18} color="#92400E" />
          </TouchableOpacity>
        </View>
      ) : null}
      <NavigationContainer>{content}</NavigationContainer>
      {user && covered ? <PrivacyCover /> : null}
    </View>
  );
};

/* global __DEV__ */
const ScreenCaptureGuard = () => {
  usePreventScreenCapture();
  return null;
};

const App = () => {
  const qaCaptureEnabled = isQaCaptureEnabled();

  useEffect(() => {
    configureNotifications();

    if (__DEV__ || process.env.EXPO_PUBLIC_RUN_PIN_TEST === 'true') {
      if (process.env.EXPO_PUBLIC_RUN_PIN_TEST === 'true') {
        import('./dev/netSecSpike')
          .then(({ runNetworkSecurityTest }) => {
            runNetworkSecurityTest?.();
          })
          .catch((err) => {
            console.error('[netSecSpike] Failed to load:', err);
          });
      }
    }
  }, []);

  return (
    <MenuProvider>
      {!qaCaptureEnabled ? <ScreenCaptureGuard /> : null}
      <AuthenticatedUserProvider>
        <BiometricLockProvider>
          <UnreadMessagesProvider>
            <RootNavigator />
          </UnreadMessagesProvider>
        </BiometricLockProvider>
      </AuthenticatedUserProvider>
    </MenuProvider>
  );
};

const styles = StyleSheet.create({
  integrityBanner: {
    alignItems: 'center',
    backgroundColor: '#FEF3C7',
    borderBottomColor: '#FCD34D',
    borderBottomWidth: 1,
    flexDirection: 'row',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  integrityText: {
    color: '#92400E',
    flex: 1,
    fontSize: 12,
    marginHorizontal: 8,
  },
  loading: {
    alignItems: 'center',
    flex: 1,
    justifyContent: 'center',
  },
  privacyCover: {
    alignItems: 'center',
    backgroundColor: '#0F172A',
    bottom: 0,
    justifyContent: 'center',
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
    zIndex: 9999,
  },
  root: {
    flex: 1,
  },
});

export { App, RootNavigator };
export default registerRootComponent(App);

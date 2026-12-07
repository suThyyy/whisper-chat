import PropTypes from 'prop-types';
import * as ImagePicker from 'expo-image-picker';
import { SafeAreaView } from 'react-native-safe-area-context';
import React, { useState, useEffect, useContext, useCallback } from 'react';
import {
  Text,
  View,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';

import Cell from '../components/Cell';
import Avatar from '../components/Avatar';
import { profileApi } from '../api/profileApi';
import AppTextInput from '../components/AppTextInput';
import { colors, layout, spacing } from '../config/constants';
import { prepareAvatarImage } from '../platform/media/avatarImage';
import { AuthenticatedUserContext } from '../contexts/AuthenticatedUserContext';
import {
  ABOUT_MAX_LENGTH,
  describeAccountError,
  validateProfileInput,
  DISPLAY_NAME_MAX_LENGTH,
} from '../platform/security/authInput';

const Profile = ({
  api = profileApi,
  imagePicker = ImagePicker,
  prepareAvatar = prepareAvatarImage,
}) => {
  const {
    avatarVersion = 0,
    bumpAvatarVersion,
    updateProfile,
    user,
  } = useContext(AuthenticatedUserContext);
  const [displayName, setDisplayName] = useState(user?.displayName || '');
  const [about, setAbout] = useState('');
  const [localPreviewUri, setLocalPreviewUri] = useState(null);
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [saving, setSaving] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  useEffect(() => {
    let active = true;

    if (!api || typeof api.getMe !== 'function') {
      setLoadingProfile(false);
      return undefined;
    }

    api
      .getMe()
      .then((response) => {
        if (!active || !response?.data) {
          return;
        }

        if (typeof response.data.displayName === 'string') {
          setDisplayName(response.data.displayName);
        }

        if (typeof response.data.about === 'string') {
          setAbout(response.data.about);
        }
      })
      .catch(() => {
        // fallback to authenticated context displayName
      })
      .finally(() => {
        if (active) {
          setLoadingProfile(false);
        }
      });

    return () => {
      active = false;
    };
  }, [api]);

  const handleSaveProfile = useCallback(async () => {
    if (saving || avatarBusy) {
      return;
    }

    setErrorMessage('');
    setSuccessMessage('');

    const validationError = validateProfileInput({ about, displayName });

    if (validationError) {
      setErrorMessage(validationError);
      return;
    }

    const payload = {
      about: about.trim(),
      displayName: displayName.trim(),
    };

    setSaving(true);

    try {
      const updated =
        typeof updateProfile === 'function'
          ? await updateProfile(payload)
          : (await api.updateMe(payload))?.data;

      if (updated) {
        setDisplayName(updated.displayName ?? payload.displayName);
        setAbout(updated.about ?? payload.about);
      }

      setSuccessMessage('Đã cập nhật hồ sơ.');
    } catch (error) {
      setErrorMessage(describeAccountError(error));
    } finally {
      setSaving(false);
    }
  }, [about, api, avatarBusy, displayName, saving, updateProfile]);

  const handlePickAvatar = useCallback(async () => {
    if (saving || avatarBusy) {
      return;
    }

    setErrorMessage('');
    setSuccessMessage('');

    try {
      if (typeof imagePicker.requestMediaLibraryPermissionsAsync === 'function') {
        const perm = await imagePicker.requestMediaLibraryPermissionsAsync();

        if (perm && perm.granted === false) {
          setErrorMessage('Vui lòng cấp quyền truy cập thư viện ảnh để đổi ảnh đại diện.');
          return;
        }
      }

      const result = await imagePicker.launchImageLibraryAsync({
        allowsEditing: true,
        allowsMultipleSelection: false,
        aspect: [1, 1],
        exif: false,
        mediaTypes: ['images'],
        quality: 1,
      });

      if (!result || result.canceled || !result.assets || !result.assets[0]) {
        return;
      }

      setAvatarBusy(true);
      const prepared = await prepareAvatar(result.assets[0]);

      await api.uploadAvatar({
        bytes: prepared.bytes,
        contentType: prepared.contentType,
      });

      setLocalPreviewUri(prepared.uri || null);

      if (typeof bumpAvatarVersion === 'function') {
        bumpAvatarVersion();
      }

      setSuccessMessage('Đã cập nhật ảnh đại diện.');
    } catch (error) {
      if (error && (error.code === 'AVATAR_TOO_LARGE' || error.status === 413)) {
        setErrorMessage('Ảnh đại diện vượt quá giới hạn 512 KiB.');
      } else if (error && (error.code === 'AVATAR_INVALID' || error.code === 'AVATAR_EMPTY')) {
        setErrorMessage(error.message);
      } else {
        setErrorMessage(describeAccountError(error));
      }
    } finally {
      setAvatarBusy(false);
    }
  }, [api, avatarBusy, bumpAvatarVersion, imagePicker, prepareAvatar, saving]);

  const handleDeleteAvatar = useCallback(async () => {
    if (saving || avatarBusy) {
      return;
    }

    setErrorMessage('');
    setSuccessMessage('');
    setAvatarBusy(true);

    try {
      await api.deleteAvatar();
      setLocalPreviewUri(null);

      if (typeof bumpAvatarVersion === 'function') {
        bumpAvatarVersion();
      }

      setSuccessMessage('Đã xóa ảnh đại diện.');
    } catch (error) {
      setErrorMessage(describeAccountError(error));
    } finally {
      setAvatarBusy(false);
    }
  }, [api, avatarBusy, bumpAvatarVersion, saving]);

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.avatarContainer}>
          <Avatar
            api={api}
            displayName={displayName || user?.displayName || user?.email || ''}
            localUri={localPreviewUri}
            refreshKey={avatarVersion}
            size={96}
            userId={user?.uid || null}
          />
          <View style={styles.avatarActions}>
            <TouchableOpacity
              accessibilityLabel="Đổi ảnh đại diện"
              accessibilityRole="button"
              disabled={avatarBusy || saving}
              onPress={handlePickAvatar}
              style={styles.avatarButton}
            >
              {avatarBusy ? (
                <ActivityIndicator color="white" size="small" />
              ) : (
                <Text style={styles.avatarButtonText}>Đổi ảnh đại diện</Text>
              )}
            </TouchableOpacity>
            <TouchableOpacity
              accessibilityLabel="Xóa ảnh đại diện"
              accessibilityRole="button"
              disabled={avatarBusy || saving}
              onPress={handleDeleteAvatar}
              style={styles.deleteAvatarButton}
            >
              <Text style={styles.deleteAvatarText}>Xóa ảnh</Text>
            </TouchableOpacity>
          </View>
          <Text style={styles.privacyNote}>
            Lưu ý: Ảnh đại diện hiển thị cho bạn bè/nhóm chung và KHÔNG được mã hóa đầu-cuối (E2EE).
          </Text>
        </View>

        {errorMessage ? (
          <Text accessibilityRole="alert" style={styles.errorText}>
            {errorMessage}
          </Text>
        ) : null}

        {successMessage ? <Text style={styles.successText}>{successMessage}</Text> : null}

        <View style={styles.infoContainer}>
          <View style={styles.card}>
            <View style={[styles.fieldBlock, styles.cellDivider]}>
              <Text style={styles.fieldLabel}>Tên hiển thị</Text>
              <AppTextInput
                maxLength={DISPLAY_NAME_MAX_LENGTH}
                onChangeText={setDisplayName}
                placeholder="Nhập tên hiển thị"
                style={styles.input}
                value={displayName}
              />
            </View>

            <Cell
              title="Email"
              subtitle={user?.email || 'Chưa có email'}
              icon="mail-outline"
              iconColor="black"
              showForwardIcon={false}
              style={styles.cellDivider}
            />

            <View style={styles.fieldBlock}>
              <Text style={styles.fieldLabel}>Giới thiệu</Text>
              <AppTextInput
                maxLength={ABOUT_MAX_LENGTH}
                multiline
                onChangeText={setAbout}
                placeholder="Nhập giới thiệu"
                style={[styles.input, styles.aboutInput]}
                value={about}
              />
            </View>
          </View>

          <TouchableOpacity
            accessibilityLabel="Lưu hồ sơ"
            accessibilityRole="button"
            disabled={saving || avatarBusy || loadingProfile}
            onPress={handleSaveProfile}
            style={styles.saveButton}
          >
            {saving ? (
              <ActivityIndicator color="white" size="small" />
            ) : (
              <Text style={styles.saveButtonText}>Lưu hồ sơ</Text>
            )}
          </TouchableOpacity>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  aboutInput: {
    minHeight: 72,
    textAlignVertical: 'top',
  },
  avatarActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.md,
  },
  avatarButton: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: 10,
    justifyContent: 'center',
    minWidth: 140,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  avatarButtonText: {
    color: 'white',
    fontSize: 14,
    fontWeight: '600',
  },
  avatarContainer: {
    alignItems: 'center',
    marginTop: layout.pageTopInset,
    paddingHorizontal: layout.pageInset,
  },
  card: {
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    overflow: 'hidden',
  },
  cellDivider: {
    borderBottomColor: '#e0e0e0',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  container: {
    backgroundColor: '#F8FAFC',
    flex: 1,
  },
  content: {
    paddingBottom: spacing.xl,
  },
  deleteAvatarButton: {
    alignItems: 'center',
    backgroundColor: '#FEE2E2',
    borderRadius: 10,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  deleteAvatarText: {
    color: colors.red,
    fontSize: 14,
    fontWeight: '600',
  },
  errorText: {
    color: colors.red,
    fontSize: 14,
    marginHorizontal: layout.pageInset,
    marginTop: spacing.sm,
    textAlign: 'center',
  },
  fieldBlock: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  fieldLabel: {
    color: '#475569',
    fontSize: 13,
    fontWeight: '600',
    marginBottom: spacing.xxs,
  },
  infoContainer: {
    marginTop: spacing.md,
    paddingHorizontal: layout.pageInset,
    width: '100%',
  },
  input: {
    backgroundColor: '#F1F5F9',
    borderRadius: 8,
    color: '#0F172A',
    fontSize: 15,
    paddingHorizontal: spacing.sm,
    paddingVertical: 10,
  },
  privacyNote: {
    color: '#64748B',
    fontSize: 12,
    marginTop: spacing.xs,
    textAlign: 'center',
  },
  saveButton: {
    alignItems: 'center',
    backgroundColor: colors.teal,
    borderRadius: 12,
    height: 48,
    justifyContent: 'center',
    marginTop: spacing.md,
  },
  saveButtonText: {
    color: 'white',
    fontSize: 16,
    fontWeight: '600',
  },
  successText: {
    color: '#15803D',
    fontSize: 14,
    marginHorizontal: layout.pageInset,
    marginTop: spacing.sm,
    textAlign: 'center',
  },
});

Profile.propTypes = {
  api: PropTypes.object,
  imagePicker: PropTypes.object,
  prepareAvatar: PropTypes.func,
};

export default Profile;

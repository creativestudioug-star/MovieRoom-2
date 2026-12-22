package com.moviestream.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CardGiftcard
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Email
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.Phone
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.moviestream.app.data.local.CatalogueCategory
import com.moviestream.app.ui.components.MovieRoomGradientButton
import com.moviestream.app.ui.components.MovieStreamPlayIcon
import com.moviestream.app.ui.components.MovieStreamWordmark
import com.moviestream.app.ui.theme.MsBgPrimary
import com.moviestream.app.ui.theme.MsBgSecondary
import com.moviestream.app.ui.theme.MsBorder
import com.moviestream.app.ui.theme.MsCardBg
import com.moviestream.app.ui.theme.MsRed
import com.moviestream.app.ui.theme.MsSuccess
import com.moviestream.app.ui.theme.MsTextPrimary
import com.moviestream.app.ui.theme.MsTextSecondary
import com.moviestream.app.ui.tv.LocalIsTvMode
import com.moviestream.app.ui.tv.TvFilterChip
import com.moviestream.app.ui.tv.tvFocusable
import com.moviestream.app.ui.viewmodel.AppViewModel
import com.moviestream.app.util.Validators

/**
 * Screen B: Movie Stream Authentication (Sign In, Sign Up, Forgot Password).
 * Connects directly to `/api/mobile/auth` backed by Supabase Auth.
 */
@Composable
fun AuthScreen(
    viewModel: AppViewModel,
    onAuthSuccess: () -> Unit
) {
    val uiState by viewModel.uiState.collectAsState()
    val isTvMode = LocalIsTvMode.current
    var isRegister by remember { mutableStateOf(false) }
    var fullName by remember { mutableStateOf("") }
    var identifier by remember { mutableStateOf("") } // Email or Phone on Sign In
    var email by remember { mutableStateOf("") }
    var phone by remember { mutableStateOf("") }
    var referralCode by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var confirmPassword by remember { mutableStateOf("") }
    var passwordVisible by remember { mutableStateOf(false) }
    var confirmPasswordVisible by remember { mutableStateOf(false) }
    var preferredCategory by remember { mutableStateOf<CatalogueCategory?>(CatalogueCategory.TRANSLATED) }
    var whatsappOptIn by remember { mutableStateOf(false) }
    var acceptedTerms by remember { mutableStateOf(false) }
    var isLoading by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var infoMessage by remember { mutableStateOf<String?>(null) }
    var showForgotDialog by remember { mutableStateOf(false) }

    val fieldColors = OutlinedTextFieldDefaults.colors(
        focusedContainerColor = MsCardBg,
        unfocusedContainerColor = MsCardBg,
        focusedBorderColor = MsRed,
        unfocusedBorderColor = MsBorder,
        focusedTextColor = MsTextPrimary,
        unfocusedTextColor = MsTextPrimary,
        cursorColor = MsRed,
        focusedLeadingIconColor = MsTextPrimary,
        unfocusedLeadingIconColor = MsTextSecondary,
        focusedTrailingIconColor = MsTextPrimary,
        unfocusedTrailingIconColor = MsTextSecondary,
        focusedPlaceholderColor = MsTextSecondary,
        unfocusedPlaceholderColor = MsTextSecondary
    )

    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .fillMaxSize()
            .background(MsBgPrimary)
            .background(
                Brush.verticalGradient(
                    colors = listOf(MsRed.copy(alpha = 0.16f), Color.Transparent, MsBgPrimary)
                )
            )
            .imePadding()
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            modifier = Modifier
                .widthIn(max = if (isTvMode) 520.dp else 460.dp)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 24.dp, vertical = if (isTvMode) 22.dp else 32.dp)
        ) {
            MovieStreamPlayIcon(size = 72.dp)
            Spacer(Modifier.height(10.dp))
            MovieStreamWordmark(fontSize = 34.sp)
            Spacer(Modifier.height(6.dp))
            Text(
                text = if (isRegister) "Create your Movie Stream account" else "Sign in to stream movies & series",
                style = MaterialTheme.typography.bodyLarge,
                color = MsTextSecondary,
                textAlign = TextAlign.Center
            )

            Spacer(Modifier.height(22.dp))

            // Mode Switcher (Sign In / Sign Up)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(MsBgSecondary)
                    .border(1.dp, MsBorder, RoundedCornerShape(12.dp))
                    .padding(4.dp)
            ) {
                AuthTabButton(
                    label = "Sign In",
                    selected = !isRegister,
                    modifier = Modifier.weight(1f),
                    onClick = {
                        isRegister = false
                        errorMessage = null
                        infoMessage = null
                    }
                )
                AuthTabButton(
                    label = "Create Account",
                    selected = isRegister,
                    modifier = Modifier.weight(1f),
                    onClick = {
                        isRegister = true
                        errorMessage = null
                        infoMessage = null
                    }
                )
            }

            Spacer(Modifier.height(20.dp))

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(18.dp))
                    .background(MsBgSecondary)
                    .border(1.dp, MsBorder, RoundedCornerShape(18.dp))
                    .padding(18.dp)
            ) {
                if (!errorMessage.isNullOrBlank()) {
                    Text(
                        text = errorMessage!!,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MsRed,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(MsRed.copy(alpha = 0.14f))
                            .border(1.dp, MsRed.copy(alpha = 0.4f), RoundedCornerShape(10.dp))
                            .padding(12.dp)
                    )
                    Spacer(Modifier.height(14.dp))
                }

                if (!infoMessage.isNullOrBlank()) {
                    Text(
                        text = infoMessage!!,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MsSuccess,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(MsSuccess.copy(alpha = 0.14f))
                            .border(1.dp, MsSuccess.copy(alpha = 0.4f), RoundedCornerShape(10.dp))
                            .padding(12.dp)
                    )
                    Spacer(Modifier.height(14.dp))
                }

                if (isRegister) {
                    OutlinedTextField(
                        value = fullName,
                        onValueChange = { fullName = it; errorMessage = null },
                        placeholder = { Text("Full Name") },
                        leadingIcon = { Icon(Icons.Outlined.Person, contentDescription = null) },
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        colors = fieldColors,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(12.dp))
                    OutlinedTextField(
                        value = email,
                        onValueChange = { email = it; errorMessage = null },
                        placeholder = { Text("Email Address") },
                        leadingIcon = { Icon(Icons.Outlined.Email, contentDescription = null) },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        colors = fieldColors,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(12.dp))
                    OutlinedTextField(
                        value = phone,
                        onValueChange = { phone = it; errorMessage = null },
                        placeholder = { Text("Phone Number (e.g. 0772 123456)") },
                        leadingIcon = { Icon(Icons.Outlined.Phone, contentDescription = null) },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Phone),
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        colors = fieldColors,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(12.dp))
                } else {
                    OutlinedTextField(
                        value = identifier,
                        onValueChange = { identifier = it; errorMessage = null },
                        placeholder = { Text("Email or Phone Number") },
                        leadingIcon = { Icon(Icons.Outlined.Email, contentDescription = null) },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        colors = fieldColors,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(12.dp))
                }

                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it; errorMessage = null },
                    placeholder = { Text("Password") },
                    leadingIcon = { Icon(Icons.Outlined.Lock, contentDescription = null) },
                    trailingIcon = {
                        IconButton(onClick = { passwordVisible = !passwordVisible }) {
                            Icon(
                                imageVector = if (passwordVisible) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                contentDescription = if (passwordVisible) "Hide password" else "Show password"
                            )
                        }
                    },
                    visualTransformation = if (passwordVisible) VisualTransformation.None else PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    colors = fieldColors,
                    modifier = Modifier.fillMaxWidth()
                )

                if (isRegister) {
                    Spacer(Modifier.height(12.dp))
                    OutlinedTextField(
                        value = confirmPassword,
                        onValueChange = { confirmPassword = it; errorMessage = null },
                        placeholder = { Text("Confirm Password") },
                        leadingIcon = { Icon(Icons.Outlined.Lock, contentDescription = null) },
                        trailingIcon = {
                            IconButton(onClick = { confirmPasswordVisible = !confirmPasswordVisible }) {
                                Icon(
                                    imageVector = if (confirmPasswordVisible) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                    contentDescription = if (confirmPasswordVisible) "Hide password" else "Show password"
                                )
                            }
                        },
                        visualTransformation = if (confirmPasswordVisible) VisualTransformation.None else PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        colors = fieldColors,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(12.dp))
                    OutlinedTextField(
                        value = referralCode,
                        onValueChange = {
                            referralCode = it.uppercase().filter { ch -> ch.isLetterOrDigit() }.take(16)
                            errorMessage = null
                        },
                        placeholder = { Text("Referral Code (optional, e.g. YUSY2026)") },
                        leadingIcon = { Icon(Icons.Outlined.CardGiftcard, contentDescription = null) },
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        colors = fieldColors,
                        modifier = Modifier.fillMaxWidth()
                    )
                }

                if (!isRegister) {
                    Row(
                        horizontalArrangement = Arrangement.End,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 8.dp)
                    ) {
                        Text(
                            text = "Forgot Password?",
                            style = MaterialTheme.typography.labelLarge,
                            color = MsRed,
                            modifier = Modifier
                                .tvFocusable(
                                    onClick = { showForgotDialog = true },
                                    shape = RoundedCornerShape(8.dp),
                                    focusedScale = 1.04f,
                                    focusedBorderColor = MsTextPrimary
                                )
                                .padding(horizontal = 6.dp, vertical = 4.dp)
                        )
                    }
                }

                Spacer(Modifier.height(14.dp))

                // Optional Language Category preference right on sign-in (never mandatory or permanent)
                Column(
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(
                        text = "Starting Category (Optional — switch anytime)",
                        style = MaterialTheme.typography.labelMedium,
                        color = MsTextSecondary,
                        fontWeight = FontWeight.Medium
                    )
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        TvFilterChip(
                            label = "Translated Movies",
                            selected = preferredCategory == CatalogueCategory.TRANSLATED,
                            onClick = {
                                preferredCategory = if (preferredCategory == CatalogueCategory.TRANSLATED) null else CatalogueCategory.TRANSLATED
                            },
                            modifier = Modifier.weight(1f)
                        )
                        TvFilterChip(
                            label = "Non-Translated",
                            selected = preferredCategory == CatalogueCategory.NON_TRANSLATED,
                            onClick = {
                                preferredCategory = if (preferredCategory == CatalogueCategory.NON_TRANSLATED) null else CatalogueCategory.NON_TRANSLATED
                            },
                            modifier = Modifier.weight(1f)
                        )
                    }
                }

                if (isRegister) {
                    Spacer(Modifier.height(14.dp))
                    Column(
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        AuthConsentCheckboxRow(
                            checked = whatsappOptIn,
                            text = "I agree to opt in and receive WhatsApp messages from MovieStream (welcome messages, account updates, and support). *",
                            onToggle = {
                                whatsappOptIn = !whatsappOptIn
                                errorMessage = null
                            }
                        )
                        AuthConsentCheckboxRow(
                            checked = acceptedTerms,
                            text = "I agree to the Terms and Conditions and Privacy Policy (moviestream.uk/terms & /privacy). *",
                            onToggle = {
                                acceptedTerms = !acceptedTerms
                                errorMessage = null
                            }
                        )
                    }
                }

                Spacer(Modifier.height(18.dp))

                MovieRoomGradientButton(
                    onClick = {
                        errorMessage = null
                        infoMessage = null
                        if (isRegister) {
                            when {
                                fullName.trim().length < 2 ->
                                    errorMessage = "Enter your full name"
                                !Validators.isValidEmail(email) ->
                                    errorMessage = "Enter a valid email address"
                                phone.trim().length < 9 ->
                                    errorMessage = "Enter a valid phone number (e.g. 0772 123456)"
                                !Validators.isValidPassword(password) ->
                                    errorMessage = "Password must be at least 8 characters"
                                password != confirmPassword ->
                                    errorMessage = "Passwords do not match"
                                !whatsappOptIn ->
                                    errorMessage = "Please opt in to receive WhatsApp messages from MovieStream to continue."
                                !acceptedTerms ->
                                    errorMessage = "Please agree to the Terms and Conditions and Privacy Policy to create an account."
                                else -> {
                                    isLoading = true
                                    viewModel.signUp(
                                        fullName = fullName,
                                        email = email,
                                        phone = phone,
                                        password = password,
                                        referralCode = referralCode.takeIf { it.isNotBlank() },
                                        preferredCategory = preferredCategory,
                                        whatsappOptIn = whatsappOptIn,
                                        acceptedTerms = acceptedTerms
                                    ) { res ->
                                        isLoading = false
                                        res.onSuccess { needsConfirmation ->
                                            if (needsConfirmation) {
                                                infoMessage = "Account created! Check $email to confirm your email, then sign in."
                                                isRegister = false
                                                identifier = email
                                            } else {
                                                onAuthSuccess()
                                            }
                                        }.onFailure { err ->
                                            errorMessage = err.message ?: "Registration failed"
                                        }
                                    }
                                }
                            }
                        } else {
                            when {
                                identifier.isBlank() ->
                                    errorMessage = "Enter your email address or phone number"
                                password.isBlank() ->
                                    errorMessage = "Enter your password"
                                else -> {
                                    isLoading = true
                                    viewModel.login(
                                        identifier = identifier,
                                        password = password,
                                        preferredCategory = preferredCategory
                                    ) { res ->
                                        isLoading = false
                                        res.onSuccess { onAuthSuccess() }
                                            .onFailure { err -> errorMessage = err.message ?: "Sign in failed" }
                                    }
                                }
                            }
                        }
                    },
                    enabled = !isLoading,
                    height = 52.dp,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    if (isLoading) {
                        CircularProgressIndicator(
                            color = MsTextPrimary,
                            strokeWidth = 2.5.dp,
                            modifier = Modifier.size(22.dp)
                        )
                    } else {
                        Text(
                            text = if (isRegister) "Create Account" else "Sign In",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.Bold,
                            color = MsTextPrimary
                        )
                    }
                }
            }

            Spacer(Modifier.height(20.dp))

            Row(
                horizontalArrangement = Arrangement.Center,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = if (isRegister) "Already have an account? " else "New to Movie Stream? ",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MsTextSecondary
                )
                Text(
                    text = if (isRegister) "Sign In" else "Sign Up",
                    style = MaterialTheme.typography.labelLarge,
                    color = MsRed,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier
                        .clickable {
                            isRegister = !isRegister
                            errorMessage = null
                            infoMessage = null
                        }
                        .padding(4.dp)
                )
            }
        }
    }

    if (showForgotDialog) {
        var resetInput by remember { mutableStateOf(identifier) }
        var busy by remember { mutableStateOf(false) }
        AlertDialog(
            onDismissRequest = { if (!busy) showForgotDialog = false },
            containerColor = MsBgSecondary,
            title = { Text("Reset Password", color = MsTextPrimary) },
            text = {
                Column {
                    Text(
                        "Enter your registered email or phone number to receive a password reset link.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MsTextSecondary
                    )
                    Spacer(Modifier.height(12.dp))
                    OutlinedTextField(
                        value = resetInput,
                        onValueChange = { resetInput = it },
                        placeholder = { Text("Email or Phone") },
                        singleLine = true,
                        colors = fieldColors,
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        busy = true
                        viewModel.forgotPassword(resetInput) { res ->
                            busy = false
                            showForgotDialog = false
                            res.onSuccess { infoMessage = it }
                                .onFailure { errorMessage = it.message }
                        }
                    },
                    enabled = !busy && resetInput.isNotBlank(),
                    colors = ButtonDefaults.buttonColors(containerColor = MsRed)
                ) {
                    Text(if (busy) "Sending…" else "Send Link", color = MsTextPrimary)
                }
            },
            dismissButton = {
                TextButton(enabled = !busy, onClick = { showForgotDialog = false }) {
                    Text("Cancel", color = MsTextSecondary)
                }
            }
        )
    }

    val deviceBlock = uiState.deviceLimitBlock
    if (deviceBlock != null) {
        AlertDialog(
            onDismissRequest = { if (!uiState.isSwappingDevice) viewModel.clearDeviceLimitBlock() },
            containerColor = MsBgSecondary,
            icon = { Icon(Icons.Outlined.Devices, contentDescription = null, tint = MsRed) },
            title = {
                Text(
                    text = "Device Limit Reached (${deviceBlock.activeCount}/${deviceBlock.maxDevices})",
                    color = MsTextPrimary
                )
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        text = deviceBlock.error,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MsTextSecondary
                    )
                    deviceBlock.devices.forEach { dev ->
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(MsCardBg)
                                .border(1.dp, MsBorder, RoundedCornerShape(10.dp))
                                .padding(horizontal = 12.dp, vertical = 10.dp)
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = dev.deviceName.ifBlank { dev.deviceType },
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = MsTextPrimary
                                )
                                Text(
                                    text = "${dev.deviceType} · Active ${dev.lastActiveAt.take(10)}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MsTextSecondary
                                )
                            }
                            TextButton(
                                enabled = !uiState.isSwappingDevice,
                                onClick = {
                                    viewModel.swapBlockedDeviceAndRetryLogin(
                                        deviceRecordId = dev.id,
                                        identifier = identifier,
                                        password = password,
                                        preferredCategory = preferredCategory
                                    ) { swapRes ->
                                        swapRes.onSuccess { onAuthSuccess() }
                                            .onFailure { err -> errorMessage = err.message }
                                    }
                                }
                            ) {
                                Text(
                                    text = if (uiState.isSwappingDevice) "…" else "Remove",
                                    color = MsRed,
                                    fontWeight = FontWeight.Bold
                                )
                            }
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = !uiState.isSwappingDevice,
                    onClick = { viewModel.clearDeviceLimitBlock() }
                ) {
                    Text("Close", color = MsTextSecondary)
                }
            }
        )
    }
}

@Composable
private fun AuthTabButton(
    label: String,
    selected: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit
) {
    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier
            .tvFocusable(
                onClick = onClick,
                shape = RoundedCornerShape(9.dp),
                focusedScale = 1.03f,
                focusedBorderColor = MsTextPrimary
            )
            .background(if (selected) MsRed else Color.Transparent, RoundedCornerShape(9.dp))
            .padding(vertical = 10.dp)
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelLarge,
            fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
            color = if (selected) MsTextPrimary else MsTextSecondary
        )
    }
}

@Composable
private fun AuthConsentCheckboxRow(
    checked: Boolean,
    text: String,
    onToggle: () -> Unit
) {
    Row(
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
            .fillMaxWidth()
            .tvFocusable(
                onClick = onToggle,
                shape = RoundedCornerShape(10.dp),
                focusedScale = 1.02f,
                focusedBorderColor = MsTextPrimary,
                unfocusedBorderColor = if (checked) MsRed.copy(alpha = 0.55f) else MsBorder
            )
            .background(MsCardBg, RoundedCornerShape(10.dp))
            .padding(horizontal = 10.dp, vertical = 8.dp)
    ) {
        Checkbox(
            checked = checked,
            onCheckedChange = null,
            colors = CheckboxDefaults.colors(
                checkedColor = MsRed,
                uncheckedColor = MsTextSecondary,
                checkmarkColor = MsTextPrimary
            ),
            modifier = Modifier.size(22.dp)
        )
        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall,
            color = MsTextSecondary,
            modifier = Modifier.weight(1f)
        )
    }
}
